import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { scopeId } from "../src/types.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const SECRET = "web-run-ownership-secret".repeat(2);

const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "web-run-owner-")) }));
const core = createServer(built.app, {
  ...testCore(built),
  ...browserSessionDeps,
  replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
  signingSecret: SECRET,
});
core.listen(0);
const coreBase = `http://localhost:${(core.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((r) => core.close(() => r()));
  await built.runtime.stop();
});

function browser(user: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie: browserSessionCookie(user),
      origin: browserSessionDeps.portalUrl,
    },
  };
}

test("another user cannot see a run's queued text, or edit, withdraw or answer its runs", async () => {
  const threadRef = `web:alice:${crypto.randomUUID()}`;
  const submit = async (text: string): Promise<string> => {
    const r = await fetch(
      `${coreBase}/api/turn`,
      browser("alice", { method: "POST", body: JSON.stringify({ text, threadRef, midTurn: "queue" }) }),
    );
    const runId = ((await r.json()) as { runId?: string }).runId;
    assert.ok(runId);
    return runId;
  };
  const live = await submit("alice private first");
  const queued = await submit("alice private second");
  const discover = (user: string) =>
    fetch(`${coreBase}/api/runs/active?threadRef=${encodeURIComponent(threadRef)}`, browser(user));
  assert.deepEqual(((await (await discover("alice")).json()) as { queued?: Array<{ text: string }> }).queued, [
    { runId: queued, text: "alice private second" },
  ]);
  assert.deepEqual(await (await discover("bob")).json(), { runId: null, run: null });
  const edit = await fetch(
    `${coreBase}/api/runs/${queued}/input`,
    browser("bob", {
      method: "PATCH",
      body: JSON.stringify({ text: "rewritten", expectedText: "alice private second" }),
    }),
  );
  assert.equal(edit.status, 404);
  assert.equal(
    (await fetch(`${coreBase}/api/runs/${queued}/withdraw`, browser("bob", { method: "POST" }))).status,
    404,
  );
  const answer = JSON.stringify({ kind: "client_result", callId: "c1", result: { content: "forged" } });
  assert.equal(
    (await fetch(`${coreBase}/api/runs/${live}/signal`, browser("bob", { method: "POST", body: answer }))).status,
    404,
  );
  assert.deepEqual(await built.signals.pending(live), []);
  const untouched = await built.runs.get(queued);
  assert.equal(untouched?.status, "pending");
  assert.equal(untouched?.request.text, "alice private second");
  const withdrawn = await fetch(`${coreBase}/api/runs/${queued}/withdraw`, browser("alice", { method: "POST" }));
  assert.deepEqual([withdrawn.status, ((await withdrawn.json()) as { withdrawn?: boolean }).withdrawn], [200, true]);
});

test("another user cannot inspect or control a session's swarm", async () => {
  const session = await built.sessions.getOrCreateByThread(
    `web:alice:${crypto.randomUUID()}`,
    "dm",
    scopeId("personal", "alice"),
  );
  await built.sessions.addParticipant(session.id, "alice");
  const path = `${coreBase}/api/sessions/${encodeURIComponent(session.id)}/swarm`;
  const control = JSON.stringify({ action: "control", memberId: "m1", state: "stopped" });
  assert.notEqual((await fetch(path, browser("alice"))).status, 403);
  assert.equal((await fetch(path, browser("bob"))).status, 403);
  assert.equal((await fetch(path, browser("bob", { method: "POST", body: control }))).status, 403);
  for (const action of ["spawn", "send", "context"]) {
    const refused = await fetch(
      path,
      browser("alice", { method: "POST", body: JSON.stringify({ action, requestId: "r", text: "t", context: {} }) }),
    );
    assert.equal(refused.status, 400, action);
    assert.deepEqual(await refused.json(), { error: "only swarm controls are available here" });
  }
});

test("the active-run lookup finds a Slack DM or private-channel run only for someone who may use it", async () => {
  await built.app.upsertChannels(
    [{ channelId: "PRIVRUNS", name: "private-runs", isPrivate: true }],
    [{ channelId: "PRIVRUNS", principalId: "alice" }],
  );
  const dm = `dm:D-${crypto.randomUUID()}`;
  const channel = `ch:PRIVRUNS:${crypto.randomUUID()}`;
  for (const conversation of [
    { kind: "dm" as const, threadRef: dm, audience: [] },
    { kind: "channel" as const, channelRef: "PRIVRUNS", threadRef: channel, audience: [] },
  ]) {
    const { run } = await built.runs.enqueue({
      sessionId: conversation.threadRef,
      request: {
        surface: "slack",
        actor: { id: "alice", type: "internal" },
        origin: { kind: "human" },
        conversation,
        text: "private work",
      },
    });
    const lookup = async (user: string) =>
      (await fetch(
        `${coreBase}/api/runs/active?threadRef=${encodeURIComponent(conversation.threadRef)}`,
        browser(user),
      ).then((r) => r.json())) as { runId: string | null; run: { status?: string } | null };
    const own = await lookup("alice");
    assert.deepEqual([own.runId, own.run?.status], [run.id, "pending"], conversation.kind);
    assert.deepEqual(await lookup("bob"), { runId: null, run: null }, conversation.kind);
  }
});

test("deleted sessions purge terminal runs and orphaned runs stay unreadable even if the thread is recreated", async () => {
  const threadRef = `web:alice:${crypto.randomUUID()}`;
  const session = await built.sessions.getOrCreateByThread(threadRef, "dm", scopeId("personal", "alice"));
  const { run } = await built.runs.enqueue({
    sessionId: threadRef,
    request: {
      surface: "web",
      actor: { id: "alice", type: "internal" },
      origin: { kind: "human" },
      conversation: { kind: "dm", threadRef, audience: [{ id: "alice", type: "internal" }] },
      text: "deleted chat prompt",
    },
  });
  const claimed = (await built.runs.claimById(run.id, "test-worker", 60_000))!;
  await built.runs.complete(run.id, claimed.leaseToken!, { status: "ok", sessionId: session.id, reply: "secret" });
  await built.signals.send(run.id, { kind: "steer", text: "late steer" });
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}`, browser("alice"))).status, 200);
  await built.sessions.deleteSession(session.id);
  assert.equal(await built.runs.get(run.id), null);
  assert.deepEqual(await built.signals.pending(run.id), []);
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}`, browser("alice"))).status, 404);

  const emptyRef = `web:alice:${crypto.randomUUID()}`;
  const empty = await built.sessions.getOrCreateByThread(emptyRef, "dm", scopeId("personal", "alice"));
  const { run: emptyRun } = await built.runs.enqueue({
    sessionId: emptyRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: emptyRef, audience: [] } },
  });
  assert.equal(await built.sessions.deleteSessionIfEmpty(empty.id), false);
  const emptyClaim = (await built.runs.claimById(emptyRun.id, "test-worker", 60_000))!;
  await built.runs.complete(emptyRun.id, emptyClaim.leaseToken!, { status: "silent", sessionId: empty.id });
  assert.equal(await built.sessions.deleteSessionIfEmpty(empty.id), true);
  assert.equal(await built.runs.get(emptyRun.id), null);

  const orphanRef = `web:alice:${crypto.randomUUID()}`;
  const { run: orphan } = await built.runs.enqueue({
    sessionId: orphanRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: orphanRef, audience: [] } },
  });
  const orphanClaim = (await built.runs.claimById(orphan.id, "test-worker", 60_000))!;
  await built.runs.complete(orphan.id, orphanClaim.leaseToken!, { status: "ok", sessionId: "gone-id", reply: "old" });
  assert.equal((await fetch(`${coreBase}/api/runs/${orphan.id}`, browser("alice"))).status, 404);
  assert.equal((await fetch(`${coreBase}/api/runs/${orphan.id}/events`, browser("alice"))).status, 404);
  await built.sessions.getOrCreateByThread(orphanRef, "dm", scopeId("personal", "alice"));
  assert.equal((await fetch(`${coreBase}/api/runs/${orphan.id}`, browser("alice"))).status, 404);

  const liveOrphanRef = `web:alice:${crypto.randomUUID()}`;
  const { run: liveOrphan } = await built.runs.enqueue({
    sessionId: liveOrphanRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: liveOrphanRef, audience: [] } },
  });
  await built.runs.claimById(liveOrphan.id, "test-worker", 60_000);
  await built.runs.noteTurnUserSeq(liveOrphan.id, 0);
  assert.equal((await fetch(`${coreBase}/api/runs/${liveOrphan.id}`, browser("alice"))).status, 404);
  assert.equal(await built.app.activeRunForThread(liveOrphanRef, "alice"), null);

  const chOrphanRef = `ch:PRIVRUNS:${crypto.randomUUID()}`;
  const { run: chOrphan } = await built.runs.enqueue({
    sessionId: chOrphanRef,
    request: {
      ...run.request,
      conversation: { kind: "channel", channelRef: "PRIVRUNS", threadRef: chOrphanRef, audience: [] },
    },
  });
  const chClaim = (await built.runs.claimById(chOrphan.id, "test-worker", 60_000))!;
  await built.runs.complete(chOrphan.id, chClaim.leaseToken!, { status: "ok", sessionId: "gone-ch", reply: "old" });
  assert.equal((await fetch(`${coreBase}/api/runs/${chOrphan.id}`, browser("alice"))).status, 404);
});
