import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { createControlService } from "../src/api/control-service.ts";
import { sharedChatScope } from "../src/sessions/shared-chat.ts";
import { personalScope } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { settle } from "./support/settle.ts";
import { isSidebarSession } from "../src/sessions/session-syscalls.ts";
import type { Agent } from "../src/agent/agent.ts";

const threadRef = "web:owner:6f0a9c1e-3b52-4c8e-9a41-7d2f5e8b1c03";
const solo = { kind: "dm" as const, threadRef, audience: [] };
const shared = { kind: "group" as const, channelRef: threadRef, threadRef, audience: [] };

async function chatWith(name: string, agent?: Agent) {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), name)) }), agent ? { agent } : {});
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
      origin: { kind: "human" },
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
  const fired = { ...solo, threadRef: "web:owner:0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f" };
  await built.app.turn({
    surface: "web",
    actor: { externalId: "owner" },
    conversation: fired,
    text: "GO",
    fireAndForget: true,
  });
  const forgotten = (await built.sessions.getByThread(fired.threadRef))!;
  const refused = await built.app.addSessionParticipants(tenant, forgotten.id, "owner", ["member"], ["member"]);
  assert.equal(refused.status, "forbidden");
  await built.sessions.shareChat(
    tenant,
    forgotten.id,
    [forgotten.id],
    ["member"],
    sharedChatScope(fired.threadRef),
    new Map(),
  );
  assert.equal((await built.sessions.get(forgotten.id))!.fireAndForget, undefined);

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
  const late = { surface: "web", actor: { externalId: "owner" }, conversation: solo, text: "LATE" } as const;
  assert.equal((await built.app.turn({ ...late, fireAndForget: true })).status, "ok");
  assert.equal((await current()).fireAndForget, undefined);

  assert.equal(await built.app.entersSharedChat(threadRef), true);
  assert.equal((await say("member", shared, "hello from the newcomer")).status, "ok");
  const request = (await built.sessions.listLlmRequests(session.id)).at(-1)!.promptEnvelope as { messages?: unknown[] };
  assert.match(JSON.stringify(request.messages), /SOLO_TOPIC/);
  assert.equal((await say("owner", shared, "and the owner again")).status, "ok");
  assert.equal((await say("outsider", shared, "let me in")).status, "refused");
  const second = { ...shared, threadRef: "web:member:0b6d2f4a-8c1e-4f73-a5d9-3e7c1b2a9f60" };
  assert.equal((await say("member", second, "a second chat in this one's scope")).status, "refused");
  assert.equal((await say("owner", solo, "a send built before the switch")).status, "ok");
  assert.equal((await built.sessions.listLlmRequests(session.id)).at(-1)!.scopeLabel, sharedChatScope(threadRef));
  const fork = await built.app.forkSession(session.id, "member");
  assert.deepEqual([fork?.session.type, fork?.session.scopeId], ["dm", personalScope("member")]);

  const fire = await built.sessions.getOrCreateByThread("cron:fire", "group", sharedChatScope(threadRef));
  const cron = await built.app.createCron({
    ownerScopeId: sharedChatScope(threadRef),
    owner: "member",
    createdBy: "member",
    action: "check in",
    schedule: { everyMs: 60_000 },
  });
  await built.sessions.addParticipant(fire.id, "member");
  assert.equal((await built.app.getSessionForViewer(fire.id, { actorId: "member" }))?.session.id, fire.id);

  assert.equal((await built.app.removeSessionParticipant(tenant, session.id, "member", "owner")).status, "forbidden");
  assert.equal((await built.app.removeSessionParticipant(tenant, session.id, "owner", "member")).status, "ok");
  assert.equal(await built.app.getSessionForViewer(session.id, { actorId: "member" }), null);
  assert.equal((await built.app.removeSessionParticipant(tenant, session.id, "owner", "member")).status, "ok");
  const people = { by: { id: "owner", name: "owner" }, members: [{ id: "member", name: "member" }] };
  const saved = await built.sessions.getItems(session.id);
  assert.deepEqual(
    saved.flatMap((item) => (item.kind === "Wake" ? [item.body] : [])),
    ["added", "removed"].map((action) => ({ kind: "members_changed", action, ...people })),
  );
  assert.doesNotMatch(JSON.stringify(reconstructMessagesFromHistory(saved)), /members_changed/);
  const control = createControlService(built.app, built.scheduler);
  const removed = {
    actorId: "member",
    scopeId: personalScope("member"),
    audienceScopeId: personalScope("member"),
    internalAudience: true,
    exp: Date.now() + 60_000,
  };
  assert.equal((await control.patchCron(cron.id, { title: "renamed" }, removed)).ok, false);
  assert.equal((await control.setCronEnabled(cron.id, false, removed)).ok, true);
  assert.equal((await control.setCronEnabled(cron.id, true, removed)).ok, false);
  assert.equal((await control.deleteCron(cron.id, removed)).ok, true);
  assert.deepEqual(await built.sessions.participantsOf(fire.id), []);
  await built.sessions.addParticipant(fire.id, "member");
  assert.equal(await built.app.getSessionForViewer(fire.id, { actorId: "member" }), null);
  assert.equal(await built.app.forkSession(fire.id, "member"), null);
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
    assert.equal((await current()).scopeId, sharedChatScope(threadRef));
    const live = (await built.runs.activeForThread(threadRef))!;
    assert.equal(live.request.conversation.kind, "group");
    assert.equal((await built.app.getRun(live.id, "member"))?.status, "running");
    const view = await built.app.getSessionForViewer(session.id, { actorId: "member" });
    assert.match(JSON.stringify(view?.items), /a long private question/);

    built.runtime.start();
    const queued = await say("member", shared, "can I jump in?", true);
    assert.deepEqual([queued.status, queued.steered], ["queued", undefined]);
    assert.equal((await built.app.getRun(queued.runId!, "owner"))?.input?.speakerId, "member");
    assert.notEqual(queued.runId, (await built.runs.activeForThread(threadRef))?.id);
    const next = await say("member", shared, "and one more thing", true);
    const earlier = await say("owner", solo, "a follow-up queued before the switch", true);

    resume();
    assert.equal((await replying).status, "ok");
    for (const run of [queued, next, earlier])
      assert.equal((await built.runs.waitFor(run.runId!)).result?.status, "ok");
    assert.equal((await built.sessions.listLlmRequests(session.id)).at(-1)!.scopeLabel, sharedChatScope(threadRef));
    assert.equal((await built.runs.get(earlier.runId!))?.request.conversation.kind, "group");
    assert.equal((await built.app.getRun(earlier.runId!, "member"))?.status, "done");
    await built.app.addSessionParticipants(tenant, session.id, "owner", ["outsider"], ["outsider"]);
    assert.equal((await built.app.getRun(earlier.runId!, "owner"))?.status, "done");
    assert.equal(await built.app.getRun(queued.runId!, "owner"), null);
  } finally {
    resume();
    built.sessions.recordLlmRequest = record;
  }
});

test("a subagent's pending approval moves with the chat, and sessions started from a shared chat are private", async () => {
  const { built, say, session, current } = await chatWith("shared-chat-approval-");
  const child = await built.sessions.getOrCreateByThread(
    "subagent:held",
    "group",
    personalScope("owner"),
    undefined,
    "web",
  );
  await built.sessions.setParentSession(child.id, session.id);
  await built.sessions.addParticipant(child.id, "owner");
  const request = { surface: "web", actor: { externalId: "owner" }, conversation: solo, text: "run it" };
  await built.approvals.put("HELD", { sessionId: child.id, command: "echo hi", createdAt: Date.now(), request });
  assert.equal(
    (await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"], ["member"])).status,
    "ok",
  );
  assert.deepEqual(
    [(await current()).scopeId, (await built.sessions.get(child.id))!.scopeId],
    [sharedChatScope(threadRef), sharedChatScope(threadRef)],
  );
  assert.deepEqual(
    [
      (await built.app.listSessionApprovals(tenant, child.id, "owner")).map((approval) => approval.requestId),
      (await built.app.listSessionApprovals(tenant, child.id, "member")).length,
    ],
    [["HELD"], 0],
  );
  assert.equal((await say("member", shared, "hello?")).status, "ok");
  const fork = await built.app.forkSession(child.id, "owner");
  const spawned = await built.app.spawnSession("member", { scopeId: sharedChatScope(threadRef) });
  assert.deepEqual(
    [fork?.session.type, fork?.session.scopeId, spawned?.session.type, spawned?.session.scopeId],
    ["dm", personalScope("owner"), "dm", personalScope("member")],
  );
  const asks = async (who: string) => (await built.app.sessionRow(who, { id: session.id }))?.subagents?.asking;
  assert.deepEqual([await asks("owner"), await asks("member")], [1, undefined]);
  await built.approvals.put("OWN", { ...(await built.approvals.get("HELD"))!, sessionId: session.id });
  const waits = async (who: string) => (await built.app.sessionRow(who, { id: session.id }))?.approvals?.pending;
  assert.deepEqual([await waits("owner"), await waits("member")], [1, undefined]);
});

test("a session the chat's bot starts stays in the chat, wears its bot, opens for its members and reports back", async (t) => {
  const ran: string[] = [];
  let started = "";
  let refusal = "";
  const told: boolean[] = [];
  const audiences: unknown[] = [];
  const followed: Array<string | boolean | undefined> = [];
  const agent: Agent = {
    async runTurn(turn) {
      ran.push(turn.session.id);
      const mail = (await turn.tools.sessionSyscalls!.receive?.()) ?? [];
      if (mail.some((got) => got.text.includes("and the tests")))
        followed.push(turn.session.id, turn.readOnly, turn.runtimeActorId);
      if (turn.input.includes("hand it more")) {
        const sent = await turn.tools.sessionSyscalls!.write({
          peer: true,
          wake: true,
          target: started,
          text: "and the tests",
        });
        followed.push(sent.ok && sent.delivered);
      }
      const asked = turn.input.includes("split it off");
      if (asked) told.push(Boolean(turn.environment?.includes("for everyone in it to read")));
      const opened = asked
        ? await turn.tools.sessionSyscalls!.start!({ text: "do the work", title: "Work", fork: false })
        : undefined;
      if (opened?.ok) {
        started = opened.sessionId;
        audiences.push(opened.besideChat ? "chat" : opened.onlyRequester && "requester");
      } else if (opened) refusal = opened.message;
      return { reply: "done", modelCalls: 1 };
    },
  };
  const { built, say, session } = await chatWith("shared-chat-start-", agent);
  built.runtime.start();
  t.after(() => built.runtime.stop());
  await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"], ["member"]);
  const bot = (await built.app.personas!.create("owner", { name: "Ada" })) as { value: { id: string } };
  await built.sessions.setPersona(session.id, bot.value.id);
  await built.featureFlags.setEnabled("bot-first", personalScope("owner"), true, "admin");
  assert.equal((await say("owner", shared, "split it off")).status, "ok");
  const child = (await built.sessions.get(started))!;
  assert.deepEqual(
    [child.scopeId, child.parentSessionId, child.personaId],
    [sharedChatScope(threadRef), session.id, bot.value.id],
  );
  assert.equal((await built.app.getSessionForViewer(child.id, { actorId: "member" }))?.session.id, child.id);
  assert.equal(await built.app.getSessionForViewer(child.id, { actorId: "outsider" }), null);
  await settle(async () => ran.lastIndexOf(session.id) > ran.indexOf(child.id) && ran.includes(child.id));
  assert.equal((await say("owner", shared, "hand it more")).status, "ok");
  await settle(async () => followed.length === 4);
  assert.deepEqual(followed, ["queued_turn", child.id, undefined, "owner"]);
  assert.equal((await say("member", shared, "hand it more")).status, "ok");
  await settle(async () => followed.length === 8);
  assert.deepEqual(followed.slice(4), ["queued_turn", child.id, undefined, "member"]);
  const aside = { surface: "web", actor: { externalId: "owner" }, conversation: shared, text: "split it off" };
  await built.app.turn({ ...aside, origin: { kind: "human" }, privateSessionMessage: true });
  assert.deepEqual([started, refusal], [child.id, "a read-only turn cannot create sessions."]);
  assert.equal((await say("member", shared, "split it off")).status, "ok");
  const own = (await built.sessions.get(started))!;
  assert.deepEqual([own.type, own.scopeId, own.parentSessionId], ["dm", personalScope("member"), undefined]);
  assert.equal(await built.app.getSessionForViewer(own.id, { actorId: "owner" }), null);
  assert.deepEqual(told, [true, false, false]);
  assert.deepEqual(audiences, ["chat", "requester"]);
  const mine = { scopeId: personalScope("owner") };
  const dm = (await built.app.spawnSession("owner", mine))!.session;
  assert.equal(await built.app.spawnSession("owner", { ...mine, parentSessionId: dm.id }), null);
  assert.deepEqual([isSidebarSession(child), isSidebarSession({ ...dm, parentSessionId: session.id })], [true, false]);
  await built.app.removeSessionParticipant(tenant, session.id, "owner", "member");
  assert.equal(await built.app.getSessionForViewer(child.id, { actorId: "member" }), null);
  started = child.id;
  assert.equal((await say("member", shared, "hand it more")).status, "refused");
  assert.equal((await say("owner", shared, "hand it more")).status, "ok");
  await settle(async () => followed.length === 12);
  assert.deepEqual(followed.slice(8), ["queued_turn", child.id, undefined, "owner"]);
});

test("members open files attached in the chat, before and after it was shared", async () => {
  const { built, session } = await chatWith("shared-chat-files-");
  const attach = async (who: string, conversation: typeof solo | typeof shared, name: string) => {
    const blob = await built.blobTransfer.put(Buffer.from(name));
    const attachments = [{ name, mimetype: "text/plain", sizeBytes: blob.sizeBytes, blobId: blob.blobId }];
    assert.equal(
      (await built.app.turn({ surface: "web", actor: { externalId: who }, conversation, text: name, attachments }))
        .status,
      "ok",
    );
    const sent = (await built.sessions.getItems(session.id)).flatMap((item) =>
      Array.isArray(item.body.attachments) ? (item.body.attachments as Array<{ artifactId: string }>) : [],
    );
    return sent.at(-1)!.artifactId;
  };
  const opens = async (who: string, id: string) => (await built.app.fileForViewer(tenant, id, who, false)) !== null;
  const before = await attach("owner", solo, "before.txt");
  assert.equal(await opens("member", before), false);
  assert.equal(
    (await built.app.addSessionParticipants(tenant, session.id, "owner", ["member"], ["member"])).status,
    "ok",
  );
  assert.equal(await opens("member", before), true);
  const after = await attach("member", shared, "after.txt");
  assert.equal(await opens("owner", after), true);
  assert.equal(await opens("outsider", before), false);
});

test("people suggested for a mention are those the person shares the most chats with, then the rest of the directory", async () => {
  const { built, say, session } = await chatWith("shared-chat-suggest-");
  const suggested = async (who: string, limit = 8) =>
    (await built.app.suggestedPeople(tenant, who, limit)).map((person) => person.principalId);
  await built.app.upsertDirectory([
    ...["owner", "member", "outsider"].map((principalId) => ({
      principalId,
      displayName: principalId,
      type: "internal" as const,
    })),
    { principalId: "helper", displayName: "a helper bot", type: "internal", isBot: true },
    { principalId: "guest", displayName: "a guest", type: "guest" },
  ]);
  assert.deepEqual(await suggested("owner"), ["member", "outsider"]);

  const second = { ...solo, threadRef: "web:owner:1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a" };
  assert.equal((await say("owner", second, "SECOND_TOPIC")).status, "ok");
  const other = (await built.sessions.getByThread(second.threadRef))!;
  for (const [chat, people] of [
    [session.id, ["member", "outsider"]],
    [other.id, ["outsider"]],
  ] as const)
    assert.equal((await built.app.addSessionParticipants(tenant, chat, "owner", people, people)).status, "ok");

  assert.deepEqual(await suggested("owner"), ["outsider", "member"]);
  assert.deepEqual(await suggested("owner", 1), ["outsider"]);
  assert.deepEqual(await suggested("member"), ["outsider", "owner"]);
});
