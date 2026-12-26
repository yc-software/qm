import { channelPair, privateRoom, seedChannels } from "./support/directory-fixtures.ts";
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
import { claimRun } from "./support/claim-run.ts";

const SECRET = "web-run-ownership-secret".repeat(2);

const databaseUrl = testDatabaseUrl();
const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "web-run-owner-")), databaseUrl }));
const core = createServer(built.app, {
  ...testCore(built),
  ...browserSessionDeps,
  replayDedupe: createPostgresReplayDedupe(databaseUrl),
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
  await seedChannels(built.app, [privateRoom("PRIVRUNS", "private-runs")], [channelPair("PRIVRUNS", "alice")]);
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

test("session deletion refuses in-flight runs and atomically purges terminal runs, signals, and activity", async () => {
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
  assert.equal(await built.sessions.deleteSession(session.id), false);
  assert.ok(await built.sessions.get(session.id));
  const claimed = (await claimRun(built.runs, run.id, "test-worker", 60_000))!;
  assert.equal(await built.sessions.deleteSession(session.id), false);
  const consumedSig = (await built.signals.send(run.id, { kind: "steer", text: "consumed steer" }))!;
  await built.signals.acknowledge(run.id, consumedSig);
  await built.runs.complete(run.id, claimed.leaseToken!, { status: "ok", sessionId: session.id, reply: "secret" });
  await built.signals.send(run.id, { kind: "steer", text: "late steer" });
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}`, browser("alice"))).status, 200);
  assert.equal(await built.sessions.deleteSession(session.id), true);
  assert.equal(await built.runs.get(run.id), null);
  assert.deepEqual(await built.signals.pending(run.id), []);
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}`, browser("alice"))).status, 404);
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}/events`, browser("alice"))).status, 404);
  await built.sessions.getOrCreateByThread(threadRef, "dm", scopeId("personal", "alice"));
  assert.equal((await fetch(`${coreBase}/api/runs/${run.id}`, browser("alice"))).status, 404);

  const emptyRef = `web:alice:${crypto.randomUUID()}`;
  const empty = await built.sessions.getOrCreateByThread(emptyRef, "dm", scopeId("personal", "alice"));
  const { run: emptyRun } = await built.runs.enqueue({
    sessionId: emptyRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: emptyRef, audience: [] } },
  });
  assert.equal(await built.sessions.deleteSessionIfEmpty(empty.id), false);
  const emptyClaim = (await claimRun(built.runs, emptyRun.id, "test-worker", 60_000))!;
  await built.runs.complete(emptyRun.id, emptyClaim.leaseToken!, { status: "silent", sessionId: empty.id });
  assert.equal(await built.sessions.deleteSessionIfEmpty(empty.id), true);
  assert.equal(await built.runs.get(emptyRun.id), null);

  const parentRef = `web:alice:${crypto.randomUUID()}`;
  const childRef = `web:alice:${crypto.randomUUID()}`;
  const parentSess = await built.sessions.getOrCreateByThread(parentRef, "dm", scopeId("personal", "alice"));
  const childSess = await built.sessions.getOrCreateByThread(childRef, "dm", scopeId("personal", "alice"));
  await built.runs.enqueue({
    sessionId: childRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: childRef, audience: [] } },
  });
  assert.deepEqual(await built.sessions.deleteSessions([childSess.id, parentSess.id]), {
    outcome: "in_flight",
    deleted: 0,
  });
  assert.ok(await built.sessions.get(parentSess.id));
  assert.deepEqual(await built.sessions.deleteSessions([parentSess.id], { scopeId: scopeId("personal", "bob") }), {
    outcome: "not_found",
    deleted: 0,
  });
  assert.ok(await built.sessions.get(parentSess.id));

  const orphanRef = `web:alice:${crypto.randomUUID()}`;
  const { run: orphan } = await built.runs.enqueue({
    sessionId: orphanRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: orphanRef, audience: [] } },
  });
  const orphanClaim = (await claimRun(built.runs, orphan.id, "test-worker", 60_000))!;
  await built.runs.complete(orphan.id, orphanClaim.leaseToken!, { status: "ok", sessionId: "gone-id", reply: "old" });
  const retiredRef = `web:alice:${crypto.randomUUID()}`;
  const { run: retired } = await built.runs.enqueue({
    sessionId: retiredRef,
    request: { ...run.request, conversation: { kind: "dm", threadRef: retiredRef, audience: [] } },
  });
  const retiredClaim = (await claimRun(built.runs, retired.id, "test-worker", 60_000))!;
  await built.runs.fail(retired.id, retiredClaim.leaseToken!, "err", { retry: false });
  const { run: pendingPreSession } = await built.runs.enqueue({
    sessionId: `web:alice:${crypto.randomUUID()}`,
    request: { ...run.request, conversation: { kind: "dm", threadRef: orphanRef, audience: [] } },
  });
  const { readFileSync } = await import("node:fs");
  const { createPgPool } = await import("../src/persistence/pg-pool.ts");
  const { testTenant } = await import("./support/test-tenant.ts");
  const pgPool = createPgPool(databaseUrl);
  try {
    const leftSigs = await pgPool
      .forTenant(testTenant)
      .q("SELECT count(*)::int AS n FROM run_signals WHERE run_id = $1", [run.id]);
    assert.equal(leftSigs[0]?.n, 0);
    const liveBadRef = `web:alice:${crypto.randomUUID()}`;
    const liveBadSess = await built.sessions.getOrCreateByThread(liveBadRef, "dm", scopeId("personal", "alice"));
    const { run: liveBad } = await built.runs.enqueue({
      sessionId: liveBadRef,
      request: { ...run.request, conversation: { kind: "dm", threadRef: liveBadRef, audience: [] } },
    });
    const liveBadClaim = (await claimRun(built.runs, liveBad.id, "test-worker", 60_000))!;
    await built.runs.complete(liveBad.id, liveBadClaim.leaseToken!, {
      status: "ok",
      sessionId: liveBadSess.id,
      reply: "ok",
    });
    await built.signals.send("already-gone-run-id", { kind: "steer", text: "stale signal" });
    await pgPool
      .forTenant(testTenant)
      .q("UPDATE runs SET result = $2 WHERE id = $1", [
        liveBad.id,
        '{"status":"ok","sessionId":"' + liveBadSess.id + '","reply":"lone\\ud83d\\u0000"}',
      ]);
    await pgPool
      .forTenant(testTenant)
      .q("UPDATE runs SET status = 'failed', result = $2 WHERE id = $1", [
        retired.id,
        JSON.stringify({ status: "error", sessionId: retiredRef }),
      ]);
    await pgPool.forTenant(testTenant).transaction(async (client) => {
      await client.query(readFileSync("db/migrations/0038-purge-orphaned-session-runs.sql", "utf8"));
    });
    const orphanSigs = await pgPool
      .forTenant(testTenant)
      .q("SELECT count(*)::int AS n FROM run_signals WHERE run_id = 'already-gone-run-id'");
    assert.equal(orphanSigs[0]?.n, 0);
    assert.ok(await built.runs.get(liveBad.id));
  } finally {
    await pgPool.close();
  }
  assert.equal(await built.runs.get(orphan.id), null);
  assert.equal(await built.runs.get(retired.id), null);
  assert.equal((await fetch(`${coreBase}/api/runs/${orphan.id}`, browser("alice"))).status, 404);
  assert.ok(await built.runs.get(pendingPreSession.id));
});
