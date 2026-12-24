import { wireRunResultDeliveries, runResultDelivery } from "../src/delivery/run-result-delivery.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { testTenant } from "./support/test-tenant.ts";
import { createControlService } from "../src/api/control-service.ts";
import { candidateDestinationsFor } from "../src/core/orchestrator/turn-helpers.ts";
import { jsonbStringify } from "../src/util/text.ts";
import { createSessionMailbox, type SessionMessage } from "../src/sessions/session-mailbox.ts";
import { test } from "node:test";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { call, fakeToolContext } from "./support/agent-tools-fixtures.ts";
import assert from "node:assert/strict";
import {
  requiresDelegation,
  sessionTreeRuns,
  delegatedAuthorization,
  isPersonFire,
  stopSessionTree,
  ANCESTOR_STOP,
  type SessionSyscallDeps,
} from "../src/sessions/session-syscalls.ts";
import { deliverSubagentMail } from "../src/sessions/subagent-mail.ts";
import { scopeId, type Conversation, type Principal, type ScopeId, type Session, personalScope } from "../src/types.ts";
import type { Run, RunStore } from "../src/runs/run-store.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import { actor, scope, conversation, rig, freshSession, testSessionSyscalls } from "./support/session-syscalls.ts";
import type { InputExtra } from "./support/turn-extra.ts";

const unexpectedSteer: SessionSyscallDeps["steerRun"] = async () => {
  throw new Error("unexpected steer");
};

test("siblings and children send durable deduplicated messages without new turns", async () => {
  const r = await rig();
  const parent = r.syscallsFor(r.room);
  const one = await parent.open({ task: "one", name: "one" });
  const two = await parent.open({ task: "two", name: "two" });
  assert.ok(one.ok && two.ok);
  const child = await freshSession(r.sessions, one.sessionId);
  const peer = await freshSession(r.sessions, two.sessionId);
  const sender = r.syscallsFor(child);
  const request = { target: "two", text: "shared finding", requestId: "message-one" };
  assert.equal((await sender.write(request)).ok, true);
  assert.equal((await sender.write(request)).ok, true);
  assert.equal((await r.runs.inFlightForThread(peer.threadRef)).length, 1);
  const receiver = r.syscallsFor(peer);
  const messages = await receiver.receive!();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /shared finding/);
  await receiver.acknowledge!([messages[0]!.id]);
  assert.deepEqual(await receiver.receive!(), []);
  const { run } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, origin: { kind: "direct" }, text: "parent task" },
  });
  const claimed = await r.runs.claimById(run.id, "parent-worker", 30_000);
  await r.runs.complete(run.id, claimed!.leaseToken!, { status: "ok", reply: "ready" });
  assert.equal((await sender.write({ target: "parent", text: "progress" })).ok, true);
  assert.equal((await parent.receive!()).length, 1);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);
});

test("follow-up retries recover the accepted run", async (t) => {
  const r = await rig();
  const api = r.syscallsFor(r.room);
  const opened = await api.open({ task: "work" });
  assert.ok(opened.ok);
  const enqueue = r.runs.enqueue.bind(r.runs);
  let first = true;
  t.mock.method(r.runs, "enqueue", async (input: Parameters<RunStore["enqueue"]>[0]) => {
    const receipt = await enqueue({ ...input, request: JSON.parse(jsonbStringify(input.request)) });
    if (first) {
      first = false;
      throw new Error("lost receipt");
    }
    return receipt;
  });
  const request = { target: opened.sessionId, text: "more\u0000 work\ud800", wake: true, requestId: "stable" };
  assert.equal((await api.write(request)).ok, false);
  assert.equal((await api.write(request)).ok, true);
  assert.equal((await api.write({ ...request, text: "changed" })).ok, false);
  const child = await freshSession(r.sessions, opened.sessionId);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 2);
});

test("mailbox survives recreation and rejects acknowledgements for another recipient", async () => {
  const backing = testMap<SessionMessage>();
  const mail = createSessionMailbox(backing);
  const message: SessionMessage = {
    id: "one",
    senderId: "sender",
    recipientId: "recipient",
    actor,
    text: "data",
    createdAt: 1,
  };
  await mail.send(message);
  await mail.send({ ...message, text: "replacement" });
  const restarted = createSessionMailbox(backing);
  await restarted.acknowledge("wrong", [message.id]);
  assert.equal((await restarted.pending("recipient"))[0]!.text, "data");
  await restarted.acknowledge("recipient", [message.id]);
  assert.deepEqual(await mail.pending("recipient"), []);
});

test("wait is cancelled and disabled actors cannot open or send", async () => {
  const r = await rig();
  let enabled = true;
  const factory = testSessionSyscalls({ ...r, maxAttempts: 3, enabled: async () => enabled });
  const abort = new AbortController();
  const api = factory.forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, cancel: abort.signal },
  });
  const waiting = api.receive!(60_000);
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  enabled = false;
  assert.equal((await api.open({ task: "forbidden" })).ok, false);
  assert.equal((await api.write({ target: "any", text: "forbidden" })).ok, false);
});

test("an empty mailbox check skips sender validation and a delivered message still validates", async () => {
  const r = await rig();
  let checks = 0;
  const factory = testSessionSyscalls({
    ...r,
    maxAttempts: 3,
    enabled: async () => {
      checks++;
      return true;
    },
  });
  const api = factory.forTurn({ session: r.room, scopeId: scope, request: { actor, conversation } });
  assert.deepEqual(await api.receive!(), []);
  assert.equal(checks, 0);
  const one = await api.open({ task: "one", name: "one" });
  const two = await api.open({ task: "two", name: "two" });
  assert.ok(one.ok && two.ok);
  const sender = r.syscallsFor(await freshSession(r.sessions, one.sessionId));
  assert.equal((await sender.write({ target: "two", text: "shared finding" })).ok, true);
  const peer = factory.forTurn({
    session: await freshSession(r.sessions, two.sessionId),
    scopeId: scope,
    request: { actor, conversation },
  });
  checks = 0;
  const mail = await peer.receive!();
  assert.equal(mail.length, 1);
  assert.equal(checks, 1);
});

test("coordinators and their children can delegate", async () => {
  const r = await rig();
  const factory = testSessionSyscalls({ ...r, maxAttempts: 3, enabled: async () => true });
  const api = factory.forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, surface: "slack" },
  });
  const opened = await api.open({ task: "Inspect the logs" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const childApi = factory.forTurn({
    session: child,
    scopeId: scope,
    request: { actor, conversation: { ...conversation, threadRef: child.threadRef }, surface: "slack" },
  });
  assert.ok((await childApi.open({ task: "Inspect an independent log" })).ok);
});

test("completion wakes preserve a spine trigger's delivery destination", async () => {
  const r = await rig();
  const destination = { type: "slack", target: "slack:C-trigger:100.1" };
  const parent = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    dedupKey: "trigger-parent",
    maxAttempts: 3,
    request: {
      actor,
      conversation,
      surface: "slack",
      surfaceTools: true,
      origin: { kind: "automation", destination },
      text: "inspect logs",
    },
  });
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...parent.run.request, runId: parent.run.id },
  });
  const opened = await api.open({ task: "inspect logs" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  for (const pending of await r.runs.inFlightForThread(r.room.threadRef)) {
    const parentTurn = await r.runs.claimById(pending.id, "parent", 60_000);
    assert.ok(parentTurn);
    await r.runs.complete(pending.id, parentTurn.leaseToken!, { status: "silent" });
  }
  await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(queued.id))!);
  const wake = (await r.runs.inFlightForThread(r.room.threadRef)).find((run) => run.id !== parent.run.id)!;
  assert.ok(wake);
  assert.equal(wake.request.surfaceTools, true);
  assert.equal(wake.request.deliveryTarget, undefined);
  assert.ok(wake.request.origin.kind === "automation");
  assert.deepEqual(wake.request.origin.destination, destination);
});

test("work a trigger's turn delegated reports its result to the trigger's destination", async () => {
  const r = await rig();
  const destination = { type: "slack", target: "C-trigger:100.1" };
  const { run } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    maxAttempts: 3,
    request: {
      actor,
      conversation,
      surface: "secret-drop",
      origin: { kind: "automation", fire: true, destination },
      text: "credential supplied",
    },
  });
  const finish = async (id: string, reply: string) => {
    const claimed = await r.runs.claimById(id, "w1", 60_000);
    await r.runs.complete(id, claimed!.leaseToken!, { status: "ok", reply });
    return (await r.runs.get(id))!;
  };
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...run.request, runId: run.id },
  });
  const opened = await api.open({ task: "check the booking" });
  assert.ok(opened.ok);
  assert.equal(runResultDelivery(await finish(run.id, "Checking now.")), null);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [queued] = await r.runs.inFlightForThread(child.threadRef);
  await deliverSubagentMail({ ...r, maxAttempts: 3 }, await finish(queued!.id, "done"));
  const [wake] = await r.runs.inFlightForThread(r.room.threadRef);
  const delivery = runResultDelivery(await finish(wake!.id, "Booked."));
  assert.deepEqual(delivery?.destination, destination);
  assert.equal(delivery?.text, "Booked.");
});

test("coordinator delegation follows the surface and excludes external actors", () => {
  const request = { surface: "slack", conversation };
  assert.equal(requiresDelegation(request), true);
  assert.equal(requiresDelegation({ ...request, surface: "web" }), false);
  assert.equal(requiresDelegation({ ...request, surface: "web", surfaceTools: true }), true);
  assert.equal(
    requiresDelegation({ ...request, conversation: { ...conversation, threadRef: "agent:main:subagent:test" } }),
    false,
  );
  assert.equal(
    requiresDelegation({
      ...request,
      surfaceOrigin: {
        audience: "external",
        workspace: "T2",
        author: { surface: "slack", account: "T2", id: "U9" },
        access: { companyDomains: [], companyTeamIds: [], serviceCredentials: [] },
      },
    }),
    false,
  );
  assert.equal(requiresDelegation({ ...request, swarm: { swarmId: "s1", messageId: "m1", recipientId: "w1" } }), false);
});

async function webChildRig(audience: Principal[] = [actor]) {
  const r = await rig();
  const webConversation: Conversation = { kind: "dm", threadRef: "web:alex:1", audience };
  const room = await r.sessions.getOrCreateByThread(webConversation.threadRef, "dm", scope, undefined, "web");
  await r.sessions.addParticipant(room.id, actor.id);
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: room,
    scopeId: scope,
    request: { surface: "web", conversation: webConversation, actor, origin: { kind: "human" } },
  });
  const opened = await api.open({ task: "inspect logs" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const deliver = async () => deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(queued.id))!);
  return { ...r, room, api, deliver, wakeKey: `subagent-return:${queued.id}` };
}

test("a finished child wakes an idle web parent without spine tools once", async () => {
  const r = await webChildRig();
  const current = fakeToolContext();
  const waits: number[] = [];
  current.sessionSyscalls = {
    ...r.api,
    receive: async (ms = 0) => {
      waits.push(ms);
      return [];
    },
  };
  const tools = createAgentTools({ current });
  assert.ok(tools.some((tool) => tool.name === "execute"));
  await call(
    tools.find((tool) => tool.name === "subagents")!,
    { action: "wait", timeoutMs: 60000 },
  );
  assert.ok(waits.length && waits.every((ms) => ms === 0));
  assert.equal(await r.deliver(), false);
  assert.equal(await r.deliver(), false);
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.dedupKey, r.wakeKey);
  assert.equal(wakes[0]!.request.surfaceTools, undefined);
  const factory = testSessionSyscalls({ ...r, maxAttempts: 3 });
  const binding = { session: r.room, scopeId: scope, request: wakes[0]!.request };
  assert.equal(factory.forTurn(binding).backgroundSubagents, true);
  for (const kind of ["direct", "automation", "ambient"] as const) {
    const request = { ...binding.request, origin: { kind } };
    assert.equal(factory.forTurn({ ...binding, request }).backgroundSubagents, kind === "direct");
  }
  assert.equal(wakes[0]!.request.actor.id, actor.id);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);
});

test("a parent whose room has a guest still collects its own children's results in one sender read", async () => {
  const r = await webChildRig([actor, { id: "G1", type: "guest", displayName: "Guest" }]);
  await r.deliver();
  const second = await r.api.open({ task: "second" });
  assert.ok(second.ok);
  const run = (await r.runs.inFlightForThread((await freshSession(r.sessions, second.sessionId)).threadRef))[0]!;
  const lease = (await r.runs.claimById(run.id, "w2", 60000))!.leaseToken!;
  await r.runs.complete(run.id, lease, { status: "ok", reply: "two" });
  await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(run.id))!);
  const read = r.sessions.getForParticipants;
  let reads = 0;
  r.sessions.getForParticipants = (pairs) => ((reads += 1), read(pairs));
  assert.equal((await r.api.receive!(0)).length, 2);
  assert.equal(reads, 1);
});

test("a busy parent collects completion mail at its next tool boundary without an extra wake", async () => {
  const r = await webChildRig();
  const busy = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    dedupKey: "busy-parent",
    request: {
      actor,
      conversation: { kind: "dm", threadRef: r.room.threadRef, audience: [actor] },
      origin: { kind: "human" },
      text: "hi",
    },
  });
  assert.equal(await r.deliver(), false);
  assert.equal(await r.runs.getByDedupKey(r.wakeKey), null);
  const mail = await r.api.receive!(0);
  await r.api.acknowledge!(mail.map((message) => message.id));
  const claimed = await r.runs.claimById(busy.run.id, "w1", 60000);
  await r.runs.complete(busy.run.id, claimed!.leaseToken!, { status: "ok", reply: "hello" });
  assert.equal(await r.deliver(), true);
  assert.equal(await r.runs.getByDedupKey(r.wakeKey), null);
});

test("no wake once the parent already consumed the completion", async () => {
  const r = await webChildRig();
  assert.equal(await r.deliver(), false);
  await r.api.acknowledge!((await r.mailbox.pending(r.room.id)).map((message) => message.id));
  assert.equal(await r.deliver(), true);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);
});

async function delegatedHumanRig(context: InputExtra = {}) {
  const r = await rig();
  const parent = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    dedupKey: "human-authority",
    request: {
      actor,
      conversation,
      surface: "slack",
      origin: { kind: "human" },
      addressed: true,
      text: "inspect",
      ...context,
    },
  });
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...parent.run.request, runId: parent.run.id },
  });
  const opened = await api.open({ task: "inspect", persistent: true });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  return { ...r, parent: parent.run, child, run, api };
}

test("completion wakes run Slack parents as coordinators unless the author is external", async () => {
  const author = { surface: "slack", account: "T1", id: "U1" };
  for (const surfaceOrigin of [
    { audience: "internal" as const, workspace: "T1", author },
    {
      audience: "external" as const,
      workspace: "T1",
      author,
      access: { companyDomains: [], companyTeamIds: [], serviceCredentials: [] },
    },
  ]) {
    const r = await delegatedHumanRig({ surfaceOrigin });
    const claimed = await r.runs.claimById(r.run.id, "w1", 60000);
    await r.runs.complete(r.run.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
    for (const pending of await r.runs.inFlightForThread(r.room.threadRef)) {
      const parentTurn = await r.runs.claimById(pending.id, "parent", 60_000);
      await r.runs.complete(pending.id, parentTurn!.leaseToken!, { status: "silent" });
    }
    await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(r.run.id))!);
    const wake = await r.runs.getByDedupKey(`subagent-return:${r.run.id}`);
    assert.ok(wake);
    assert.equal(wake.request.surfaceOrigin?.audience, surfaceOrigin.audience);
    assert.equal(wake.request.surfaceTools, surfaceOrigin.audience === "internal" ? true : undefined);
  }
});

test("delegated human origin keeps its identity boundaries", async () => {
  const r = await delegatedHumanRig();
  assert.equal(r.run.request.origin.kind, "human");
  assert.deepEqual(await delegatedAuthorization(r.run.request, r), {
    origin: { kind: "human" },
    readOnly: false,
    chatReplyRunId: r.parent.id,
  });
  const parentClaim = await r.runs.claimById(r.parent.id, "parent", 60_000);
  await r.runs.complete(r.parent.id, parentClaim!.leaseToken!, { status: "ok", reply: "done" });
  assert.equal((await delegatedAuthorization(r.run.request, r))?.origin.kind, "human");
  for (const patch of [
    { actor: { ...actor, id: "other" } },
    { delegatingRunId: "missing" },
    { sessionSenderId: r.child.id },
    { privateSessionMessage: true as const },
    {
      conversation: { ...r.run.request.conversation, audience: [...conversation.audience, { ...actor, id: "other" }] },
    },
    { conversation: { ...r.run.request.conversation, kind: "channel" as const, channelRef: "other" } },
  ])
    assert.equal(await delegatedAuthorization({ ...r.run.request, ...patch }, r), undefined);
  assert.deepEqual(await delegatedAuthorization({ ...r.run.request, readOnly: true }, r), {
    origin: r.parent.request.origin,
    readOnly: true,
    chatReplyRunId: r.parent.id,
  });
  await r.sessions.setParentSession(r.child.id, null);
  assert.equal(await delegatedAuthorization(r.run.request, r), undefined);
});

test("a follow-up carries its own sender's authority, not an earlier delegation's", async () => {
  const r = await delegatedHumanRig();
  const claimed = await r.runs.claimById(r.run.id, "w1", 60000);
  await r.runs.complete(r.run.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const parent = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, surface: "slack", origin: { kind: "automation" }, text: "scheduled work" },
  });
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...parent.run.request, runId: parent.run.id },
  });
  assert.ok((await api.write({ target: r.child.id, text: "new scheduled task", wake: true })).ok);
  const next = (await r.runs.inFlightForThread(r.child.threadRef))[0]!;
  assert.equal(next.request.delegatingRunId, parent.run.id);
  assert.equal((await delegatedAuthorization(next.request, r))?.origin.kind, "automation");
});

test("a subagent spawned by an owner's fire inherits the fire's automation authority", async () => {
  const r = await delegatedHumanRig({ origin: { kind: "automation" } });
  assert.equal(r.run.request.origin.kind, "automation");
  assert.deepEqual((await delegatedAuthorization(r.run.request, r))?.origin, { kind: "automation" });
  await r.sessions.removeParticipant(r.run.request.sessionSenderId!, actor.id);
  assert.equal(
    (await delegatedAuthorization(r.run.request, r))?.origin.kind,
    "automation",
    "the delegating run, not a participant row, proves whose turn it was: a fire's thread has no participants",
  );
  await r.sessions.setParentSession(r.child.id, null);
  assert.equal(await delegatedAuthorization(r.run.request, r), undefined);
});

test("a bot actor's automation turn delegates no authority to its subagents", async () => {
  const bot = await delegatedHumanRig({ origin: { kind: "automation" }, botActor: true });
  assert.equal(bot.run.request.origin.kind, "automation");
  assert.equal(await delegatedAuthorization(bot.run.request, bot), undefined);
});

test("a fire carries a person's authority unless a bot, a swarm or a conversation's own scope runs it", () => {
  const fire = { origin: { kind: "automation" as const }, actor };
  assert.equal(isPersonFire(fire), true);
  assert.equal(isPersonFire({ ...fire, botActor: true }), false);
  assert.equal(isPersonFire({ ...fire, swarm: { swarmId: "s", recipientId: "r" } as never }), false);
  assert.equal(isPersonFire({ ...fire, actor: { id: "system:channel:C1", type: "internal" } }), false);
  assert.equal(isPersonFire({ ...fire, origin: { kind: "human" } }), false);
});

test("a later participant cannot change a completion's actor or destination", async () => {
  const r = await rig();
  const bob: Principal = { id: "U2", type: "internal" };
  const sharedScope = scopeId("channel", "C1");
  const room = await r.sessions.getOrCreateByThread("ch:C1:task", "channel", sharedScope, undefined, "slack");
  const sharedConversation: Conversation = {
    kind: "channel",
    channelRef: "C1",
    threadRef: room.threadRef,
    audience: [actor, bob],
    publishMembers: [actor, bob],
  };
  for (const person of [actor, bob]) await r.sessions.addParticipant(room.id, person.id);
  const parent = await r.runs.enqueue({
    sessionId: room.threadRef,
    request: {
      actor,
      conversation: sharedConversation,
      surface: "slack",
      surfaceTools: true,
      origin: { kind: "human" },
      deliveryTarget: "slack:C1:task",
      text: "inspect",
    },
  });
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: room,
    scopeId: sharedScope,
    request: { ...parent.run.request, runId: parent.run.id },
  });
  const opened = await api.open({ task: "inspect" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  await r.runs.enqueue({
    sessionId: room.threadRef,
    request: {
      actor: bob,
      conversation: sharedConversation,
      surface: "slack",
      surfaceTools: true,
      origin: { kind: "automation", destination: { type: "slack", target: "unrelated" } },
      text: "unrelated",
    },
  });
  const claimed = await r.runs.claimById(queued.id, "w1", 60000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  for (const pending of await r.runs.inFlightForThread(room.threadRef)) {
    const parentTurn = await r.runs.claimById(pending.id, "parent", 60_000);
    assert.ok(parentTurn);
    await r.runs.complete(pending.id, parentTurn.leaseToken!, { status: "silent" });
  }
  await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(queued.id))!);
  const wake = await r.runs.getByDedupKey(`subagent-return:${queued.id}`);
  assert.ok(wake);
  assert.equal(wake.request.actor.id, actor.id);
  assert.equal(wake.request.deliveryTarget, "slack:C1:task");
  assert.deepEqual(wake.request.origin, { kind: "human" });
});

for (const surface of ["slack", "web"] as const) {
  test(`${surface} completion wakes preserve live authorization for subsequent delegated steps`, async () => {
    const r = await delegatedHumanRig({ surface });
    const claimed = await r.runs.claimById(r.run.id, "w1", 60000);
    await r.runs.complete(r.run.id, claimed!.leaseToken!, { status: "ok", reply: "step one" });
    for (const pending of await r.runs.inFlightForThread(r.room.threadRef)) {
      const parentTurn = await r.runs.claimById(pending.id, "parent", 60_000);
      assert.ok(parentTurn);
      await r.runs.complete(pending.id, parentTurn.leaseToken!, { status: "silent" });
    }
    await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(r.run.id))!);
    const wake = (await r.runs.getByDedupKey(`subagent-return:${r.run.id}`))!;
    assert.ok(wake);
    assert.equal(wake.request.origin.kind, "human");
    assert.equal(wake.request.addressed, true);
    assert.equal((await delegatedAuthorization(wake.request, r))?.origin.kind, "human");
    const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
      session: r.room,
      scopeId: scope,
      request: { ...wake.request, runId: wake.id },
    });
    assert.ok((await api.write({ target: r.child.id, text: "step two", wake: true })).ok);
    const next = (await r.runs.inFlightForThread(r.child.threadRef))[0]!;
    assert.equal((await delegatedAuthorization(next.request, r))?.origin.kind, "human");
    await r.sessions.setParentSession(r.child.id, null);
    assert.equal(await delegatedAuthorization(wake.request, r), undefined);
    assert.equal(await delegatedAuthorization(next.request, r), undefined);
  });
}

test("completed children leave only the working parent in flight and consumed returns settle", async () => {
  const r = await rig();
  const parent = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, surface: "slack", origin: { kind: "human" }, text: "work" },
  });
  await r.runs.claimById(parent.run.id, "parent", 60_000);
  const deps = { ...r, maxAttempts: 3 };
  for (let i = 0; i < 12; i++) {
    const opened = await r.syscallsFor(r.room).open({ task: `work ${i}` });
    assert.ok(opened.ok);
    const child = await freshSession(r.sessions, opened.sessionId);
    const [run] = await r.runs.inFlightForThread(child.threadRef);
    const claimed = await r.runs.claimById(run!.id, "child", 60_000);
    await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: `result ${i}` });
    const finished = (await r.runs.get(run!.id))!;
    assert.equal(await deliverSubagentMail(deps, finished), false);
    assert.equal((await sessionTreeRuns(r.sessions, r.runs, r.room)).length, 1);
  }
  const pending = await r.runs.pendingReturns();
  assert.equal(pending.length, 12);
  let received = 0;
  while (received < 12) {
    const messages = await r.syscallsFor(r.room).receive!();
    assert.ok(messages.length > 0);
    received += messages.length;
    await r.syscallsFor(r.room).acknowledge!(messages.map((message) => message.id));
  }
  assert.equal(received, 12);
  for (const run of pending) {
    assert.equal(await deliverSubagentMail(deps, run), true);
    await r.runs.markReturned(run.id);
  }
  assert.deepEqual(await r.runs.pendingReturns(), []);
  assert.equal((await sessionTreeRuns(r.sessions, r.runs, r.room)).length, 1);
});

test("unread completions survive parent shutdown and share one pending wakeup", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const parent = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, surface: "slack", origin: { kind: "human" }, text: "work" },
  });
  const active = await r.runs.claimById(parent.run.id, "parent", 60_000);
  assert.deepEqual(await r.syscallsFor(r.room).receive!(), []);
  for (let i = 0; i < 3; i++) {
    const opened = await r.syscallsFor(r.room).open({ task: `late result ${i}` });
    assert.ok(opened.ok);
    const child = await freshSession(r.sessions, opened.sessionId);
    const [run] = await r.runs.inFlightForThread(child.threadRef);
    const claimed = await r.runs.claimById(run!.id, "child", 60_000);
    await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: `late ${i}` });
    assert.equal(await deliverSubagentMail(deps, (await r.runs.get(run!.id))!), false);
  }
  await r.runs.complete(parent.run.id, active!.leaseToken!, { status: "silent" });
  for (const run of await r.runs.pendingReturns()) assert.equal(await deliverSubagentMail(deps, run), false);
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  const wake = await r.runs.claimById(wakes[0]!.id, "parent-restarted", 60_000);
  const mail = await r.syscallsFor(r.room).receive!();
  assert.equal(mail.length, 3);
  await r.syscallsFor(r.room).acknowledge!(mail.map((message) => message.id));
  for (const run of await r.runs.pendingReturns()) {
    assert.equal(await deliverSubagentMail(deps, run), true);
    await r.runs.markReturned(run.id);
  }
  assert.equal((await r.runs.get(wake!.id))!.status, "running");
  await r.runs.complete(wake!.id, wake!.leaseToken!, { status: "silent" });
  assert.deepEqual(await r.runs.pendingReturns(), []);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
});

test("legacy returned children with consumed mail release queued wakeups without cancelling user work", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const opened = await r.syscallsFor(r.room).open({ task: "old completion" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(run!.id, "child", 60_000);
  await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const finished = (await r.runs.get(run!.id))!;
  assert.equal(await deliverSubagentMail(deps, finished), false);
  await r.runs.markReturned(finished.id);
  const user = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, origin: { kind: "human" }, text: "new user work" },
  });
  await r.mailbox.acknowledge(r.room.id, [`subagent-mail-${finished.id}`]);
  assert.deepEqual(
    (await r.runs.pendingReturns()).map((pending) => pending.id),
    [finished.id],
  );
  assert.equal(await deliverSubagentMail(deps, finished), true);
  await r.runs.markReturned(finished.id);
  assert.deepEqual(await r.runs.pendingReturns(), []);
  assert.deepEqual(
    (await r.runs.inFlightForThread(r.room.threadRef)).map((pending) => pending.id),
    [user.run.id],
  );
});

test("a completion wake that consumed mail and then retries retains its turn and delegation authority", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const opened = await r.syscallsFor(r.room).open({ task: "finish" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(run!.id, "child", 60_000);
  await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const finished = (await r.runs.get(run!.id))!;
  await deliverSubagentMail(deps, finished);
  const wake = (await r.runs.inFlightForThread(r.room.threadRef))[0]!;
  const running = await r.runs.claimById(wake.id, "parent", 60_000);
  await r.mailbox.acknowledge(r.room.id, [`subagent-mail-${finished.id}`]);
  await r.runs.fail(wake.id, running!.leaseToken!, "transient failure", { retryAfterMs: 1000 });
  assert.equal(await deliverSubagentMail(deps, finished), true);
  await r.runs.markReturned(finished.id);
  assert.equal((await r.runs.get(wake.id))!.status, "pending");
  assert.equal((await r.runs.get(wake.id))!.attempts, 1);
  assert.deepEqual(await r.runs.pendingReturns(), []);
});

for (const addressed of [true, false]) {
  test(`completion inherits request context without replaying its turn, addressed=${addressed}`, async () => {
    const inherited = {
      addressed,
      surfaceTools: false,
      deliveryTarget: "slack:D1:task",
      deliveryCandidates: [{ target: "slack:D1:task", label: "Original conversation" }],
      gatewayContext: { location: "original DM", details: { channel: "D1" }, instructions: "Reply in Slack" },
      timezone: "America/Los_Angeles",
      model: "test-model",
      thinkingLevel: "high",
      fastMode: false,
      skipMemory: true,
      turnWallClockMs: 120000,
    };
    const transient: InputExtra = {
      runId: "old-run",
      attempt: 3,
      runLeaseToken: "old-lease",
      runStartedAt: 10,
      finalAttempt: true,
      approval: { requestId: "old-approval", approved: true },
      redeliveryKey: "old-envelope",
      proactiveOpener: true,
      attachments: [{ name: "old.txt", mimetype: "text/plain", sizeBytes: 1, blobId: "old-blob" }],
      inboundNotes: ["old input"],
      priorTurns: [],
      overheard: [],
      detectContext: "old detection",
      detectOpener: "old opener",
      conversationHeader: "old header",
    };
    const r = await delegatedHumanRig({ ...inherited, ...transient });
    const parent = await r.runs.claimById(r.parent.id, "parent", 60000);
    await r.runs.complete(r.parent.id, parent!.leaseToken!, { status: "silent" });
    const child = await r.runs.claimById(r.run.id, "child", 60000);
    await r.runs.complete(r.run.id, child!.leaseToken!, { status: "ok", reply: "verified result" });
    const result = (await r.runs.get(r.run.id))!;
    await deliverSubagentMail({ ...r, maxAttempts: 3 }, result);
    const wake = (await r.runs.getByDedupKey(`subagent-return:${r.run.id}`))!;
    assert.ok(wake);
    for (const [key, value] of Object.entries(inherited)) {
      if (key === "surfaceTools") continue;
      assert.deepEqual(wake.request[key as keyof OrchestratorInput], value, key);
    }
    for (const key of Object.keys(transient))
      assert.equal(wake.request[key as keyof OrchestratorInput], undefined, key);
    assert.equal(wake.request.surfaceTools, true);
    assert.equal(wake.request.delegatingRunId, r.parent.id);
    assert.equal(wake.request.sessionSenderId, r.child.id);
    assert.equal(wake.request.origin.kind, "human");
    assert.match(wake.request.text, /delegated task finished/i);
    assert.equal(wake.request.displayText, "Delegated task completed");
    assert.equal(wake.request.envelopeWrapped, true);
  });
}

test("nested delegated work retains the reminder destination without exposing surface tools", async () => {
  const r = await rig();
  const first = await r.syscallsFor(r.room).open({ task: "analyze and remind me" });
  assert.ok(first.ok);
  const child = await freshSession(r.sessions, first.sessionId);
  const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const factory = testSessionSyscalls({ ...r, maxAttempts: 3 });
  const second = await factory
    .forTurn({ session: child, scopeId: scope, request: { ...run.request, runId: run.id } })
    .open({ task: "schedule the result" });
  assert.ok(second.ok);
  const grandchild = await freshSession(r.sessions, second.sessionId);
  const request = (await r.runs.inFlightForThread(grandchild.threadRef))[0]!.request;
  assert.equal(request.surfaceTools, undefined);
  const destinations = candidateDestinationsFor(request, scope);
  const control = createControlService({
    isOpenScopeMember: async () => false,
    authorizesCapabilityScope: async () => true,
    roomAudience: async () => ({ internalRoom: true, members: [] }),
    createCron: async (input: unknown) => ({ id: "reminder", ...(input as object) }),
  } as never);
  const reminder = await control.createCron(
    testTenant,
    { schedule: { firstFireAt: Date.now() + 60_000 }, text: "the result" },
    {
      actorId: actor.id,
      scopeId: scope,
      exp: Date.now() + 60_000,
      destinations: destinations.candidates,
      defaultDestinationKey: destinations.defaultKey,
    },
  );
  assert.ok(reminder.ok);
  assert.equal(reminder.cron.destination?.target, "D1");
});

for (const status of ["ok", "pending_approval"] as const) {
  test(`child ${status} forwards files once without creating approval deliveries`, async () => {
    const r = await rig();
    const deliveries = createMemoryDeliveryStore();
    const out = await r.syscallsFor(r.room).open({ task: "prepare the report" });
    assert.ok(out.ok);
    const child = await freshSession(r.sessions, out.sessionId);
    const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
    const claimed = await r.runs.claimById(run.id, "worker", 60_000);
    const attachment = { name: "report.pdf", blobId: "report", mimetype: "application/pdf", sizeBytes: 42 };
    await r.runs.complete(run.id, claimed!.leaseToken!, {
      status,
      attachments: [attachment],
      pendingApprovals: [{ requestId: "approve-report", command: "publish", reason: "needs consent" }],
    });
    const completed = (await r.runs.get(run.id))!;
    const deps = { ...r, maxAttempts: 3, deliveries };
    await deliverSubagentMail(deps, completed);
    await deliverSubagentMail(deps, completed);
    const files = await deliveries.pending("slack");
    assert.equal(files.length, 1);
    assert.deepEqual(files[0]!.attachments, [attachment]);
    assert.equal(files[0]!.destination.target, "D1");
    const approvals = await deliveries.pending("principal");
    assert.equal(approvals.length, 0);
    assert.match((await r.mailbox.pending(r.room.id))[0]!.text, /awaiting_input/);
  });
}

test("file-only child completion is a result", async () => {
  const r = await rig();
  const deliveries = createMemoryDeliveryStore();
  const out = await r.syscallsFor(r.room).open({ task: "make a chart" });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  await r.runs.complete(run.id, claimed!.leaseToken!, {
    status: "ok",
    attachments: [{ name: "chart.png", blobId: "chart", mimetype: "image/png", sizeBytes: 1 }],
  });
  await deliverSubagentMail({ ...r, maxAttempts: 3, deliveries }, (await r.runs.get(run.id))!);
  assert.match((await r.mailbox.pending(r.room.id))[0]!.text, /Produced chart.png/);
});

test("stopping an idle coordinator cancels running and queued descendants and blocks new work", async () => {
  const r = await rig();
  const out = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const factory = testSessionSyscalls({ ...r, maxAttempts: 3 });
  const childApi = factory.forTurn({ session: child, scopeId: scope, request: { ...run.request, runId: run.id } });
  const grandchild = await childApi.open({ task: "more work" });
  assert.ok(grandchild.ok);
  assert.equal(await stopSessionTree(r, r.room), true);
  assert.equal(
    (await r.runs.inFlightForThread((await freshSession(r.sessions, grandchild.sessionId)).threadRef)).length,
    0,
  );
  assert.equal((await r.signals.pending(run.id))[0]!.signal.kind, "abort");
  const late = await childApi.open({ task: "late spawn" });
  assert.equal(late.ok, false);
  const followup = await childApi.write({ target: grandchild.sessionId, wake: true, text: "late followup" });
  assert.equal(followup.ok, false);
  await r.runs.complete(run.id, claimed!.leaseToken!, { status: "ok", reply: "late result" });
  assert.equal(await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(run.id))!), true);
  assert.match((await r.mailbox.pending(r.room.id))[0]!.text, /late result/);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);
});

test("stop still signals a queued child claimed during withdrawal", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "race the claim" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const run = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const runs = {
    ...r.runs,
    withdraw: async (id: string) => {
      await r.runs.claimById(id, "racer", 60_000);
      return false;
    },
  };
  await stopSessionTree({ ...r, runs }, r.room);
  assert.equal((await r.runs.get(run.id))!.status, "running");
  assert.equal((await r.signals.pending(run.id))[0]!.signal.kind, "abort");
});

for (const surface of ["slack", "web"] as const) {
  for (const nested of [false, true]) {
    test(`${surface}: ${nested ? "nested child" : "child"} results stay internal while files and parent replies deliver once`, async () => {
      const r = await rig();
      const deliveries = createMemoryDeliveryStore();
      wireRunResultDeliveries(r.runs, deliveries);
      const request: OrchestratorInput = {
        surface,
        actor,
        conversation,
        deliveryTarget: "D1",
        origin: { kind: "direct" },
        text: "research this",
      };
      const factory = testSessionSyscalls({ ...r, maxAttempts: 3 });
      const open = async (parent: Session) => {
        const parentRequest = (await r.runs.inFlightForThread(parent.threadRef))[0]?.request ?? request;
        const out = await factory
          .forTurn({ session: parent, scopeId: scope, request: parentRequest })
          .open({ task: "research privately" });
        assert.ok(out.ok);
        return freshSession(r.sessions, out.sessionId);
      };
      const parent = nested ? await open(r.room) : r.room;
      const child = await open(parent);
      const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
      assert.equal(queued.request.deliveryTarget, "D1");
      const first = await r.runs.claimById(queued.id, "worker", 60_000);
      await r.runs.fail(queued.id, first!.leaseToken!, "transient", { retry: true });
      const claimed = await r.runs.claimById(queued.id, "worker", 60_000);
      const attachment = { name: "report.txt", blobId: "report", mimetype: "text/plain", sizeBytes: 42 };
      await r.runs.complete(queued.id, claimed!.leaseToken!, {
        status: "ok",
        reply: "INTERNAL_CHILD_REPORT: suggested answer for parent",
        attachments: [attachment],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(
        await deliveries.pending(surface),
        [],
        "terminal listener must not publish child results or files",
      );
      const completed = (await r.runs.get(queued.id))!;
      assert.equal(
        runResultDelivery(JSON.parse(JSON.stringify(completed))),
        null,
        "serialized terminal runs remain internal",
      );
      const deps = { ...r, maxAttempts: 3, deliveries };
      await deliverSubagentMail(deps, completed);
      await deliverSubagentMail(deps, completed);
      const mail = await r.mailbox.pending(parent.id);
      assert.equal(mail.length, 1);
      assert.match(mail[0]!.text, /INTERNAL_CHILD_REPORT/);
      await r.mailbox.acknowledge(parent.id, [mail[0]!.id]);
      await deliverSubagentMail(deps, completed);
      const files = await deliveries.pending(surface);
      assert.equal(files.length, 1);
      assert.equal(files[0]!.text, "");
      assert.deepEqual(files[0]!.attachments, [attachment]);
      assert.equal(files[0]!.destination.target, "D1");
      const parentRun = (await r.runs.enqueue({ sessionId: r.room.threadRef, request })).run;
      const parentClaim = await r.runs.claimById(parentRun.id, "parent", 60_000);
      await r.runs.complete(parentRun.id, parentClaim!.leaseToken!, { status: "ok", reply: "PUBLIC_PARENT_ANSWER" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const publicResults = await deliveries.pending(surface);
      assert.deepEqual(publicResults.map((item) => item.text).filter(Boolean), ["PUBLIC_PARENT_ANSWER"]);
      assert.equal(publicResults.filter((item) => item.attachments?.length).length, 1);
    });
  }
}

test("children of a Slack group turn keep its source so external-workspace policy admits them", async () => {
  const { externalSlackRequestAllowed } = await import("../src/resolution/external-slack.ts");
  const { externalSlackNamespace } = await import("../src/slack/external-access.ts");
  const { slackSurfaceOrigin } = await import("../src/surfaces/slack/adapter.ts");
  const access = { companyDomains: ["partner.example"], companyTeamIds: ["TCOMPANY"], serviceCredentials: ["search"] };
  const policies = { ext: access };
  const admitted = (request: OrchestratorInput) =>
    externalSlackRequestAllowed({ ...request, surface: request.surface ?? "" }, policies);
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  const factory = testSessionSyscalls({
    mailbox: createSessionMailbox(testMap<SessionMessage>()),
    sessions,
    runs,
    signals: createPostgresRunSignalStore(testDatabaseUrl()),
    steerRun: unexpectedSteer,
    advisoryLock: testAdvisoryLock(),
    maxAttempts: 3,
  });
  const cases = [
    {
      threadRef: "slack:group:G1",
      request: { surfaceOrigin: slackSurfaceOrigin({ accountId: "staff", teamId: "T1", userId: "U1" }) },
    },
    {
      threadRef: `${externalSlackNamespace("T2", access)}:C2`,
      request: {
        surfaceOrigin: slackSurfaceOrigin({ accountId: "ext", teamId: "T2", userId: "U1", external: access }),
      },
    },
  ];
  for (const c of cases) {
    const group: Conversation = { kind: "group", threadRef: c.threadRef, channelRef: c.threadRef, audience: [actor] };
    const room = await sessions.getOrCreateByThread(c.threadRef, "group", scope, undefined, "slack");
    await sessions.addParticipant(room.id, actor.id);
    const syscalls = factory.forTurn({
      session: room,
      scopeId: scope,
      request: { surface: "slack", conversation: group, actor, ...c.request },
    });
    const opened = await syscalls.open({ task: "look into it" });
    assert.ok(opened.ok);
    const child = await freshSession(sessions, opened.sessionId);
    const [run] = await runs.inFlightForThread(child.threadRef);
    assert.ok(admitted(run!.request));
    assert.deepEqual(run!.request.surfaceOrigin, c.request.surfaceOrigin);
    const followed = await syscalls.write({ target: child.id, text: "more", wake: true });
    assert.ok(followed.ok, JSON.stringify(followed));
    const latest = (await runs.inFlightForThread(child.threadRef)).at(-1)!;
    assert.ok(admitted(latest.request));
    assert.deepEqual(latest.request.surfaceOrigin, run!.request.surfaceOrigin);
  }
});

test("sessions list shows only sidebar sessions the whole audience can see, and read-only or bot turns cannot create", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  const started: Array<{ forkOf?: string; text?: string; title?: string; scopeId: ScopeId }> = [];
  const room = await sessions.getOrCreateByThread("web:U1:room", "dm", scope, undefined, "web");
  await sessions.updateTitle(room.id, "room");
  const peer = await sessions.getOrCreateByThread("web:U1:peer", "dm", scope, undefined, "web");
  await sessions.updateTitle(peer.id, "peer");
  const archived = await sessions.getOrCreateByThread("web:U1:old", "dm", scope, undefined, "web");
  const elsewhere = await sessions.getOrCreateByThread("web:U1:other", "channel", scopeId("channel", "C9"));
  for (const s of [room, peer, archived, elsewhere]) await sessions.addParticipant(s.id, actor.id);
  const colleague: Principal = { id: "U2", type: "internal", displayName: "Colleague" };
  const guest: Principal = { id: "G1", type: "guest", displayName: "Guest" };
  await sessions.addParticipant(room.id, colleague.id);
  await sessions.addParticipant(room.id, guest.id);
  const factory = testSessionSyscalls({
    mailbox: createSessionMailbox(testMap<SessionMessage>()),
    sessions,
    runs,
    signals: createPostgresRunSignalStore(testDatabaseUrl()),
    steerRun: unexpectedSteer,
    advisoryLock: testAdvisoryLock(),
    maxAttempts: 3,
    conversations: {
      list: async () => [
        (await sessions.get(room.id))!,
        (await sessions.get(peer.id))!,
        { ...(await sessions.get(archived.id))!, archived: true },
        (await sessions.get(elsewhere.id))!,
        {
          ...(await sessions.get(peer.id))!,
          id: "child",
          threadRef: "agent:main:subagent:x",
          parentSessionId: room.id,
        },
      ],
      start: async (_actorId, input) => {
        started.push(input);
        return { session: { ...(await sessions.get(peer.id))!, id: "made", title: "made" } };
      },
    },
  });
  const forTurn = (
    opts: { readOnly?: boolean; botActor?: boolean; audience?: Principal[]; surface?: string; memory?: string } = {},
  ) =>
    factory.forTurn({
      session: room,
      scopeId: scope,
      ...(opts.memory ? { memoryContext: { audience: opts.memory } } : {}),
      request: {
        surface: opts.surface ?? "web",
        conversation: { kind: "dm", threadRef: room.threadRef, audience: opts.audience ?? [actor] },
        actor,
        origin: { kind: "human" },
        ...(opts.readOnly ? { readOnly: true } : {}),
        ...(opts.botActor ? { botActor: true } : {}),
      } as Parameters<typeof factory.forTurn>[0]["request"],
    });
  const web = forTurn();
  const listed = await web.list!();
  assert.ok(listed.ok);
  assert.deepEqual(listed.sessions.map((s) => [s.title, s.current]).sort(), [
    ["peer", false],
    ["room", true],
  ]);
  const shared = await forTurn({ audience: [actor, colleague] }).list!();
  assert.ok(shared.ok);
  assert.deepEqual(
    shared.sessions.map((s) => s.title),
    ["room"],
  );
  const withGuest = await forTurn({ audience: [actor, guest] }).list!();
  assert.ok(withGuest.ok);
  assert.deepEqual(withGuest.sessions, []);
  assert.deepEqual(await web.start!({ fork: false }), {
    ok: false,
    message: "new requires `text`: the new session's first message.",
  });
  assert.equal((await web.start!({ fork: false, text: "hello", title: "fresh" })).ok, true);
  assert.equal((await web.start!({ fork: true })).ok, true);
  assert.deepEqual(started, [
    { scopeId: scope, origin: { kind: "human" }, sessionSenderId: room.id, text: "hello", title: "fresh" },
    { scopeId: scope, origin: { kind: "human" }, sessionSenderId: room.id, forkOf: room.id },
  ]);
  const child = await sessions.getOrCreateByThread("agent:main:subagent:w", "dm", scope, undefined, "web");
  await sessions.updateTitle(child.id, "worker");
  await sessions.addParticipant(child.id, actor.id);
  await sessions.setParentSession(child.id, room.id);
  for (const out of [
    await web.read({ peer: true, target: child.id }),
    await web.write({ peer: true, target: child.id, text: "hi" }),
  ])
    assert.deepEqual(out, {
      ok: false,
      message: '"worker" is a subagent, not a session — use the subagents tool for it.',
    });
  const foreign = await sessions.getOrCreateByThread("agent:main:subagent:f", "dm", personalScope("U-else"));
  assert.match(JSON.stringify(await web.read({ peer: true, target: foreign.id })), /"message":"no session matches/);
  const fromChild = factory.forTurn({
    session: child,
    scopeId: scope,
    request: {
      surface: "web",
      conversation: { kind: "dm", threadRef: child.threadRef, audience: [actor] },
      actor,
      origin: { kind: "human" },
    } as Parameters<typeof factory.forTurn>[0]["request"],
  });
  for (const out of [await fromChild.list!(), await fromChild.start!({ fork: true })])
    assert.equal(out.ok, true, JSON.stringify(out));
  const cron = forTurn({ surface: "cron" });
  assert.equal((await cron.list!()).ok, true);
  assert.equal((await cron.read({ peer: true, target: peer.id })).ok, true);
  assert.equal((await cron.start!({ fork: true })).ok, true);
  const slack = forTurn({ surface: "slack" });
  for (const out of [
    await slack.list!(),
    await slack.start!({ fork: true }),
    await slack.read({ peer: true, target: peer.id }),
  ])
    assert.equal(out.ok, true, JSON.stringify(out));
  for (const blocked of [forTurn({ readOnly: true }), forTurn({ botActor: true })]) {
    const out = await blocked.start!({ fork: true });
    assert.equal(out.ok, false);
  }
  assert.equal(started.length, 5);
});

test("stopping a session tree tells its root who stopped it and its descendants that their parent was stopped", async () => {
  const sent: Array<{ runId: string; signal: unknown }> = [];
  const root = { id: "root", scopeId: personalScope("a"), threadRef: "web:root" } as unknown as Session;
  const child = {
    id: "child",
    scopeId: personalScope("a"),
    threadRef: "agent:main:subagent:child",
  } as unknown as Session;
  const stopped = await stopSessionTree(
    {
      sessions: {
        descendantsOf: async () => [{ id: child.id, rootId: root.id, threadRef: child.threadRef, parentId: root.id }],
        getMany: async () => [child],
      },
      runs: {
        inFlightForThreads: async (threadRefs: readonly string[]) =>
          threadRefs.map((threadRef) => ({ id: `run-${threadRef}`, sessionId: threadRef, status: "running" })) as Run[],
        withdraw: async () => true,
      },
      signals: {
        send: async (runId: string, signal: unknown) => {
          sent.push({ runId, signal });
          return String(sent.length);
        },
      },
    },
    root,
    "by the parent agent",
  );
  assert.equal(stopped, true);
  assert.deepEqual(
    sent.map((s) => s.signal),
    [
      { kind: "abort", reason: "by the parent agent" },
      { kind: "abort", reason: ANCESTOR_STOP, scope: "ancestor" },
    ],
  );
});

for (const origin of [
  { kind: "human", messageTs: "1", entryTs: "2" },
  { kind: "ambient", live: true, entryTs: "2" },
  { kind: "automation" },
] as const) {
  test(`nested tasks and followups inherit ${origin.kind} origin`, async () => {
    const r = await delegatedHumanRig({ origin });
    const childApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
      session: r.child,
      scopeId: scope,
      request: { ...r.run.request, runId: r.run.id },
    });
    const opened = await childApi.open({ task: "inspect nested" });
    assert.ok(opened.ok);
    const child = (await r.sessions.get(opened.sessionId))!;
    const nested = (await r.runs.list({ threadRef: child.threadRef, limit: 1 }).then(([run]) => run))!;
    assert.equal(nested.request.origin.kind, origin.kind);
    assert.equal("messageTs" in nested.request.origin, false);
    assert.equal("entryTs" in nested.request.origin, false);
    assert.equal(nested.request.delegatingRunId, r.run.id);
    assert.equal(nested.request.sessionSenderId, r.child.id);
    assert.ok((await childApi.write({ target: child.id, wake: true, text: "inspect again" })).ok);
    const followup = (await r.runs.list({ threadRef: child.threadRef, limit: 1 }).then(([run]) => run))!;
    assert.equal(followup.request.origin.kind, origin.kind);
    assert.equal(followup.request.delegatingRunId, r.run.id);
  });
}

test("detaching an ancestor revokes a descendant's delegated live authority", async () => {
  const r = await delegatedHumanRig();
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.child,
    scopeId: scope,
    request: { ...r.run.request, runId: r.run.id },
  });
  const opened = await api.open({ task: "inspect nested" });
  assert.ok(opened.ok);
  const nested = (await r.sessions.get(opened.sessionId))!;
  const run = (await r.runs.list({ threadRef: nested.threadRef, limit: 1 }).then(([run]) => run))!;
  assert.equal((await delegatedAuthorization(run.request, r))?.origin.kind, "human");
  await r.sessions.setParentSession(r.child.id, null);
  assert.equal(await delegatedAuthorization(run.request, r), undefined);
});
