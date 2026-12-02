import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sharedChatScope, sharedChatState } from "../src/sessions/shared-chat.ts";
import { personalScope } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const threadRef = "web:owner:6f0a9c1e-3b52-4c8e-9a41-7d2f5e8b1c03";
const solo = { kind: "dm" as const, threadRef, audience: [] };
const shared = { kind: "group" as const, channelRef: threadRef, threadRef, audience: [] };

async function chatWith(name: string) {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), name)) }));
  await built.app.upsertDirectory(
    ["owner", "member", "outsider"].map((principalId) => ({
      principalId,
      displayName: principalId,
      type: "internal" as const,
    })),
  );
  const say = (who: string, conversation: typeof solo | typeof shared, text: string, async = false) =>
    built.app.turn({
      surface: "web",
      actor: { externalId: who },
      conversation,
      text,
      ...(async ? { async, midTurn: "queue" as const } : {}),
    });
  assert.equal((await say("owner", solo, "SOLO_TOPIC")).status, "ok");
  const session = (await built.sessions.getByThread(threadRef))!;
  return { built, say, session, current: async () => (await built.sessions.get(session.id))! };
}

test("adding a colleague turns a private chat into a group chat in place, after confirmation", async () => {
  const { built, say, session, current } = await chatWith("shared-chat-add-");

  assert.equal(
    (await built.app.addSessionParticipants(tenant, session.id, "member", ["outsider"])).status,
    "not_found",
  );
  assert.deepEqual(await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"]), {
    status: "confirm_audience",
    gains: [{ principalId: "member", displayName: "member" }],
  });
  assert.equal(await built.app.getSessionForViewer(session.id, { actorId: "member" }), null);

  const added = await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"], ["member"]);
  assert.equal(added.status, "ok");
  assert.deepEqual(
    added.status === "ok" && added.chat?.members.map((member) => [member.principalId, member.owner ?? false]),
    [
      ["owner", true],
      ["member", false],
    ],
  );
  assert.deepEqual([(await current()).id, (await current()).scopeId], [session.id, sharedChatScope(threadRef)]);
  const view = await built.app.getSessionForViewer(session.id, { actorId: "member" });
  assert.match(JSON.stringify(view?.items), /SOLO_TOPIC/);
  assert.equal(view?.session.canContinue, true);

  assert.equal(await built.app.entersSharedChat(tenant, threadRef, "member"), true);
  assert.equal((await say("member", shared, "hello from the newcomer")).status, "ok");
  const request = (await built.sessions.listLlmRequests(session.id)).at(-1)!.promptEnvelope as { messages?: unknown[] };
  assert.match(JSON.stringify(request.messages), /SOLO_TOPIC/);
  assert.equal((await say("owner", shared, "and the owner again")).status, "ok");
  assert.equal((await say("outsider", shared, "let me in")).status, "refused");
  assert.equal((await say("owner", solo, "a stale private send")).status, "refused");
  const fork = await built.app.forkSession(session.id, "member");
  assert.deepEqual([fork?.session.type, fork?.session.scopeId], ["dm", personalScope("member")]);

  assert.equal((await built.app.removeSessionParticipant(tenant, session.id, "member", "owner")).status, "forbidden");
  assert.equal((await built.app.removeSessionParticipant(tenant, session.id, "owner", "member")).status, "ok");
  assert.equal(await built.app.getSessionForViewer(session.id, { actorId: "member" }), null);
  assert.equal((await say("member", shared, "after removal")).status, "refused");
  assert.equal((await say("owner", shared, "alone again")).status, "ok");
});

test("a colleague added while the agent replies reads at once and their message waits its turn", async () => {
  const { built, say, session, current } = await chatWith("shared-chat-mid-run-");
  const record = built.sessions.recordLlmRequest.bind(built.sessions);
  let resume!: () => void;
  const mayResume = new Promise<void>((resolve) => (resume = resolve));
  let paused!: () => void;
  const isPaused = new Promise<void>((resolve) => (paused = resolve));
  built.sessions.recordLlmRequest = async (sessionId, rec) => {
    const stored = await record(sessionId, rec);
    paused();
    await mayResume;
    return stored;
  };
  const replying = say("owner", solo, "a long private question");
  try {
    await isPaused;
    assert.equal(
      (await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"], ["member"])).status,
      "ok",
    );
    assert.equal(sharedChatState(await current()), "pending");
    assert.deepEqual(
      [(await current()).scopeId, (await current()).sharedScopeId],
      [personalScope("owner"), sharedChatScope(threadRef)],
    );
    const view = await built.app.getSessionForViewer(session.id, { actorId: "member" });
    assert.match(JSON.stringify(view?.items), /a long private question/);

    assert.equal(await built.app.entersSharedChat(tenant, threadRef, "owner"), false);
    built.runtime.start();
    const queued = await say("member", shared, "can I jump in?", true);
    assert.deepEqual([queued.status, queued.steered], ["queued", undefined]);
    assert.notEqual(queued.runId, (await built.runs.activeForThread(threadRef))?.id);
    const next = await say("member", shared, "and one more thing", true);
    const stale = await say("owner", solo, "a private follow-up", true);

    resume();
    assert.equal((await replying).status, "ok");
    for (const run of [queued, next]) assert.equal((await built.runs.waitFor(run.runId!)).result?.status, "ok");
    assert.equal((await current()).scopeId, sharedChatScope(threadRef));
    assert.equal((await built.runs.waitFor(stale.runId!)).result?.status, "refused");
  } finally {
    resume();
    built.sessions.recordLlmRequest = record;
  }
});
