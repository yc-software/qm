import { takeSignals } from "./support/build-app.ts";
import { piGoalWork } from "../src/agent/pi-messages.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { sameScopeTree, sessionTreeRuns, sessionTreeWorking, runStopped } from "../src/sessions/session-tree.ts";
import {
  isSubagentThreadRef,
  stopSessionRuns,
  PARENT_INTERRUPT,
  USER_STOP,
  USER_STOP_ALL,
} from "../src/sessions/session-syscalls.ts";

import {
  deliverSubagentMail,
  pendingWork,
  settleTreeWakes,
  sweepUnreadMailWakes,
  wakeForUnreadMail,
} from "../src/sessions/subagent-mail.ts";
import { type Principal, type Session } from "../src/types.ts";
import type { Monitor } from "../src/triggers/types.ts";
import type { Run } from "../src/runs/run-store.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import type { RunSignal } from "../src/runs/run-signal-store.ts";
import {
  actor,
  scope,
  conversation,
  type Rig,
  rig,
  recordContext,
  freshSession,
  parentRun,
  stopRoomTree,
  testSessionSyscalls,
} from "./support/session-syscalls.ts";

test("side chats cannot launch subagents until opened as a full session", async () => {
  const r = await rig();
  const sideChat = { entrySeq: 0, quote: "selected passage", occurrence: 0, expanded: false };
  const blocked = await r.syscallsFor({ ...r.room, sideChat }).open({ task: "research this passage" });
  assert.equal(blocked.ok, false);
  assert.deepEqual(await r.sessions.childrenOf(r.room.id), []);
  const opened = await r
    .syscallsFor({ ...r.room, sideChat: { ...sideChat, expanded: true } })
    .open({ task: "research this passage" });
  assert.equal(opened.ok, true);
});

test("open creates a child session with parent pointer, spawn meta, and a queued task run", async () => {
  const r = await rig({ liveReplies: true });
  const out = await r.syscallsFor(r.room).open({ task: "build a personal website for alex", name: "website" });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  assert.equal(child.parentSessionId, r.room.id);
  assert.equal(child.title, "website");
  assert.ok(isSubagentThreadRef(child.threadRef));
  assert.equal(child.spawnMeta?.deliveryTarget, "D1");
  assert.equal(child.spawnMeta?.surface, "slack");
  const inFlight = await r.runs.inFlightForThread(child.threadRef);
  assert.equal(inFlight.length, 1);
  const request = inFlight[0]!.request;
  assert.equal(request.conversation.threadRef, child.threadRef);
  assert.equal(request.deliveryTarget, "D1");
  assert.equal(request.liveReplies, true);
  assert.match(request.text, /subagent-task/);
  const steeringInput = piGoalWork([{ role: "user", content: request.text }]);
  assert.ok(steeringInput.includes("build a personal website for alex"));
});

for (const explicit of [
  {},
  { fastMode: false },
  { model: "chosen-model", thinkingLevel: "high", fastMode: false },
  { model: "chosen-model", fastMode: true },
]) {
  test(`child followups preserve only explicit runtime choices: ${JSON.stringify(explicit)}`, async () => {
    const runtimeKeys = ["model", "thinkingLevel", "fastMode"] as const;
    let defaults = { model: "old-default", thinkingLevel: "low", fastMode: true };
    const preparedInputs: OrchestratorInput[] = [];
    const r = await rig({
      prepareRequest: async (request) => {
        preparedInputs.push(request);
        return { ...defaults, ...request };
      },
    });
    const syscalls = r.syscallsFor(r.room);
    const opened = await syscalls.open({ task: "initial task", ...explicit });
    assert.ok(opened.ok);
    const child = await freshSession(r.sessions, opened.sessionId);
    const first = (await r.runs.inFlightForThread(child.threadRef))[0]!;
    for (const key of runtimeKeys) {
      assert.equal(child.spawnMeta?.[key], explicit[key as keyof typeof explicit]);
      assert.equal(Object.hasOwn(child.spawnMeta!, key), Object.hasOwn(explicit, key));
      assert.equal(first.request[key], { ...defaults, ...explicit }[key]);
    }
    const claimed = await r.runs.claimById(first.id, "worker", 60_000);
    assert.ok(claimed);
    await r.runs.complete(first.id, claimed.leaseToken!, { status: "ok", reply: "done" });
    defaults = { model: "new-default", thinkingLevel: "medium", fastMode: false };
    const followup = await syscalls.write({ wake: true, target: child.id, text: "next task" });
    assert.ok(followup.ok);
    assert.equal(followup.delivered, "queued_turn");
    const next = (await r.runs.inFlightForThread(child.threadRef))[0]!;
    for (const key of runtimeKeys) {
      assert.equal(Object.hasOwn(preparedInputs[1]!, key), Object.hasOwn(explicit, key));
      assert.equal(next.request[key], { ...defaults, ...explicit }[key]);
    }
    assert.equal((await freshSession(r.sessions, child.id)).parentSessionId, r.room.id);
  });
}

test("empty writes name the field the caller must fill", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const message = await r.syscallsFor(r.room).write({ target: opened.sessionId, text: "  " });
  assert.ok(!message.ok);
  assert.match(message.message, /^send_message requires `text`/);
  const self = await r.syscallsFor(r.room).write({ target: r.room.id, text: "hi" });
  assert.ok(!self.ok);
  assert.match(self.message, /cannot message itself/);
});

test("a wake never turns an ordinary session into a child and only leaves mail while it is busy", async () => {
  const r = await rig();
  const ordinary = await r.sessions.getOrCreateByThread("web:ordinary", "dm", scope, undefined, "web");
  await r.sessions.addParticipant(ordinary.id, actor.id);
  await recordContext(r.sessions, ordinary, { actor, conversation, surface: "web" });
  await r.runs.enqueue({
    sessionId: ordinary.threadRef,
    request: { actor, conversation, surface: "web", origin: { kind: "human" }, text: "hello" },
  });
  const out = await r.syscallsFor(r.room).write({ wake: true, target: ordinary.id, text: "new task" });
  assert.ok(out.ok);
  assert.deepEqual([out.delivered, out.busy, out.notWoken], ["queued_message", true, undefined]);
  assert.equal((await freshSession(r.sessions, ordinary.id)).parentSessionId, undefined);
  assert.equal((await r.runs.inFlightForThread(ordinary.threadRef)).length, 1);
});

test("a wake steers a busy child's running turn or starts an idle child's turn; wake:false only leaves mail", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [first] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(first!.id, "worker", 60_000);
  const busy = await r.syscallsFor(r.room).write({ wake: true, target: child.id, text: "review again" });
  assert.ok(busy.ok);
  assert.deepEqual([busy.delivered, busy.busy], ["steered", true]);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 1);
  assert.deepEqual(
    (await takeSignals(r.signals, first!.id)).map((signal) => [signal.kind, signal.text]),
    [["steer", "review again"]],
  );
  await r.runs.complete(first!.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const quiet = await r.syscallsFor(r.room).write({ wake: false, target: child.id, text: "fyi" });
  assert.ok(quiet.ok);
  assert.deepEqual([quiet.delivered, quiet.busy], ["queued_message", false]);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 0);
  assert.equal((await r.mailbox.pending(child.id)).length, 1);
  const idle = await r.syscallsFor(r.room).write({ wake: true, target: child.id, text: "one more pass" });
  assert.ok(idle.ok);
  assert.deepEqual([idle.delivered, idle.busy], ["queued_turn", false]);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 1);
});

test("nested sessions share the same tree without an artificial depth limit", async () => {
  const r = await rig();
  const first = await r.syscallsFor(r.room).open({ task: "level one" });
  assert.ok(first.ok);
  const child = await freshSession(r.sessions, first.sessionId);
  const second = await r.syscallsFor(child).open({ task: "level two" });
  assert.ok(second.ok);
  const grandchild = await freshSession(r.sessions, second.sessionId);
  const third = await r.syscallsFor(grandchild).open({ task: "level three" });
  assert.ok(third.ok);
});

test("a tree opens subagents past fifty runs in flight", async () => {
  const r = await rig();
  for (let i = 0; i < 51; i++) assert.ok((await r.syscallsFor(r.room).open({ task: `work ${i}` })).ok);
  assert.equal((await sessionTreeRuns(r.sessions, r.runs, r.room)).length, 51);
});

test("reading a tree's in-flight runs takes the same queries however deep the tree grows", async () => {
  const r = await rig();
  assert.equal(await pendingWork(r, r.room), 0);
  const query = pg.Client.prototype.query;
  const counts: number[] = [];
  let tip = r.room;
  for (let depth = 1; depth <= 4; depth++) {
    const opened = await r.syscallsFor(tip).open({ task: `level ${depth}` });
    assert.ok(opened.ok);
    tip = await freshSession(r.sessions, opened.sessionId);
    let count = 0;
    pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof query>) {
      count++;
      return query.apply(this, args);
    } as typeof query;
    try {
      assert.equal((await sessionTreeRuns(r.sessions, r.runs, r.room)).length, depth);
      assert.equal(await sessionTreeWorking(r.sessions, r.runs, r.room), true);
      assert.equal(await pendingWork(r, r.room), depth);
    } finally {
      pg.Client.prototype.query = query;
    }
    counts.push(count);
  }
  assert.equal(new Set(counts).size, 1, `queries per depth: ${counts}`);
});

test("a subagent's message to a busy sibling steers the sibling's running turn", async () => {
  const r = await rig();
  const sender = await runningChild(r, r.room, "review");
  const target = await runningChild(r, r.room, "build");
  const out = await r
    .syscallsFor(sender.session)
    .write({ wake: true, target: target.session.id, text: "auth is broken" });
  assert.deepEqual(out.ok && [out.delivered, out.busy], ["steered", true]);
  const [steer] = await takeSignals(r.signals, target.run.id);
  assert.equal(steer?.kind, "steer");
  assert.equal(steer.text, "auth is broken");
  assert.equal(steer.request?.sessionSenderId, sender.session.id);
  assert.deepEqual(
    (await r.runs.inFlightForThread(target.session.threadRef)).map((run) => run.id),
    [target.run.id],
  );
});

test("write steers a running child's turn and interrupts explicitly", async () => {
  const r = await rig();
  const syscalls = r.syscallsFor(r.room);
  const opened = await syscalls.open({ task: "watch the deploy", name: "watch_deploy" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  assert.ok(claimed);

  const steered = await syscalls.write({ wake: true, target: opened.sessionId, text: "focus on the canary" });
  assert.ok(steered.ok);
  assert.equal(steered.delivered, "steered");
  const [steer] = await takeSignals(r.signals, queued.id);
  assert.equal(steer?.kind, "steer");
  assert.equal(steer.text, "focus on the canary");
  assert.equal(steer.request?.sessionSenderId, r.room.id);
  assert.equal(steer.request?.displayText, "focus on the canary");
  assert.match(steer.request?.text ?? "", /^<subagent-message [^>]*>\nfocus on the canary\n<\/subagent-message>$/);
  assert.ok(steer.request?.text.includes(`fromSessionId="${r.room.id}"`));
  assert.deepEqual(
    (await r.runs.inFlightForThread(child.threadRef)).map((run) => run.id),
    [queued.id],
  );

  const interrupted = await syscalls.write({ target: opened.sessionId, interrupt: true });
  assert.ok(interrupted.ok);
  assert.equal(interrupted.delivered, "interrupted");
  assert.equal((await takeSignals(r.signals, queued.id))[0]!.kind, "abort");

  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const retask = await syscalls.write({ wake: true, target: "watch_deploy", text: "check it again" });
  assert.ok(retask.ok);
  assert.equal(retask.delivered, "queued_turn");
  const rerun = await r.runs.inFlightForThread(child.threadRef);
  assert.equal(rerun.length, 1);
  assert.ok(rerun.some((run) => /check it again/.test(run.request.text)));
});

test("a message whose running turn ended before the steer landed is replayed as a turn instead of being lost", async () => {
  const r = await rig();
  const target = await runningChild(r, r.room, "build");
  const steers: Array<[string, RunSignal]> = [];
  const api = testSessionSyscalls({
    ...r,
    steerRun: async (run, signal) => {
      steers.push([run.id, signal]);
      return { sent: true, terminal: true, outcome: "replayed", replayRunId: "replayed-run" };
    },
    maxAttempts: 3,
  }).forTurn({ session: r.room, scopeId: scope, request: { surface: "slack", conversation, actor } });
  const out = await api.write({ target: target.session.id, wake: true, text: "keep going" });
  assert.equal(out.ok && out.delivered, "queued_turn");
  assert.deepEqual(
    steers.map(([runId, signal]) => [runId, signal.text, signal.request?.spawned, signal.request?.sessionSenderId]),
    [[target.run.id, "keep going", true, r.room.id]],
  );
  const refusing = testSessionSyscalls({
    ...r,
    steerRun: async () => ({ sent: true, terminal: true, outcome: "refused" }),
    maxAttempts: 3,
  }).forTurn({ session: r.room, scopeId: scope, request: { surface: "slack", conversation, actor } });
  const refused = await refusing.write({ target: target.session.id, wake: true, text: "keep going" });
  assert.equal(refused.ok, false);
});

test("a retried message with the same requestId steers the running turn once", async () => {
  const r = await rig();
  const target = await runningChild(r, r.room, "build");
  const { api } = await parentRun(r);
  const first = await api.write({ target: target.session.id, wake: true, text: "use v2", requestId: "k1" });
  const again = await api.write({ target: target.session.id, wake: true, text: "use v2", requestId: "k1" });
  assert.deepEqual([first.ok && first.delivered, again.ok && again.delivered], ["steered", "steered"]);
  assert.deepEqual(
    (await r.signals.pending(target.run.id)).map(({ signal }) => [signal.kind, signal.text]),
    [["steer", "use v2"]],
  );
  assert.equal((await r.runs.inFlightForThread(target.session.threadRef)).length, 1);
  const other = await runningChild(r, r.room, "other");
  const cross = await api.write({ target: other.session.id, wake: true, text: "use v2", requestId: "k1" });
  assert.equal(cross.ok, false);
});

test("an interrupt or a read-only sender's message to a writable running turn starts a turn instead of steering", async () => {
  const r = await rig();
  const target = await runningChild(r, r.room, "build");
  const readOnly = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { surface: "slack", conversation, actor, readOnly: true },
  });
  const queued = await readOnly.write({ target: target.session.id, wake: true, text: "look again" });
  assert.deepEqual(queued.ok && [queued.delivered, queued.busy], ["queued_turn", true]);
  const interrupted = await r
    .syscallsFor(r.room)
    .write({ target: target.session.id, wake: true, interrupt: true, text: "new plan" });
  assert.equal(interrupted.ok && interrupted.delivered, "interrupted");
  assert.deepEqual(
    (await r.signals.pending(target.run.id)).map(({ signal }) => signal.kind),
    ["abort"],
  );
});

test("a Slack bot can't reach a person's running subagent or interrupt a person's turn in its own task", async () => {
  const r = await rig();
  const target = await runningChild(r, r.room, "build");
  const bot: Principal = { id: "B1", type: "internal", displayName: "Release bot" };
  await r.sessions.addParticipant(target.session.id, bot.id);
  const fromBot = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { surface: "slack", conversation, actor: bot, botActor: true },
  });
  const hidden = await fromBot.read({ target: target.session.id });
  assert.equal(hidden.ok, false);
  for (const mode of [{}, { wake: true }, { interrupt: true }])
    assert.deepEqual(await fromBot.write({ target: target.session.id, text: "drop it", ...mode }), hidden);
  const botTask = await fromBot.open({ task: "summarize the release" });
  assert.ok(botTask.ok);
  const botRun = (await r.runs.inFlightForThread((await r.sessions.get(botTask.sessionId))!.threadRef))[0]!;
  assert.ok(await r.runs.claimById(botRun.id, "worker", 60_000));
  const followUp = await r
    .syscallsFor(r.room)
    .write({ target: botTask.sessionId, wake: true, text: "include the changelog" });
  assert.deepEqual(followUp.ok && followUp.delivered, "queued_turn");
  const overPerson = await fromBot.write({ target: botTask.sessionId, interrupt: true, text: "skip it" });
  assert.deepEqual(overPerson, { ok: false, message: "a Slack bot's turn cannot interrupt a person's task" });
  assert.deepEqual(await r.signals.pending(target.run.id), []);
});

async function queuedMessage(r: Rig, target: { session: Session; run: Run }, sender: Session, text: string) {
  const { run } = await r.runs.enqueue({
    sessionId: target.session.threadRef,
    request: { ...target.run.request, sessionSenderId: sender.id, text, displayText: text },
  });
  return run;
}

async function runningChild(r: Rig, parent: Session, task: string) {
  const opened = await r.syscallsFor(parent).open({ task });
  assert.ok(opened.ok);
  const session = await freshSession(r.sessions, opened.sessionId);
  const run = (await r.runs.inFlightForThread(session.threadRef))[0]!;
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session,
    scopeId: scope,
    request: { ...run.request, runId: run.id },
  });
  return { session, run, leaseToken: claimed!.leaseToken!, api };
}

test("an interrupt stops only its target's run; the target's own subagent keeps working and reports back", async () => {
  const r = await rig();
  const lead = await runningChild(r, r.room, "lead the work");
  const opened = await lead.api.open({ task: "one lane" });
  assert.ok(opened.ok);
  const laneSession = await freshSession(r.sessions, opened.sessionId);
  const laneRun = (await r.runs.inFlightForThread(laneSession.threadRef))[0]!;
  const laneClaim = await r.runs.claimById(laneRun.id, "worker", 60_000);
  const lane = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: laneSession,
    scopeId: scope,
    request: { ...laneRun.request, runId: laneRun.id },
  });

  const interrupted = await r.syscallsFor(r.room).write({ target: lead.session.id, interrupt: true });
  assert.ok(interrupted.ok);
  assert.equal(interrupted.delivered, "interrupted");
  assert.equal((await r.signals.pending(lead.run.id))[0]!.signal.kind, "abort");
  assert.deepEqual(await r.signals.pending(laneRun.id), []);
  assert.equal((await r.runs.get(laneRun.id))!.status, "running");
  assert.ok((await lane.read({})).ok);
  await r.runs.complete(lead.run.id, lead.leaseToken, {
    status: "silent",
    stopped: true,
    stopScope: "run",
  });
  assert.ok((await lane.read({})).ok);

  await r.runs.complete(laneRun.id, laneClaim!.leaseToken!, { status: "ok", reply: "lane finished" });
  assert.equal(await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(laneRun.id))!), false);
  const [mail] = await r.mailbox.pending(lead.session.id);
  assert.match(mail!.text, /lane finished/);
  const [wake] = await r.runs.inFlightForThread(lead.session.threadRef);
  assert.equal(wake!.dedupKey, `subagent-return:${laneRun.id}`);
});

test("an interrupt with text makes that text the target's next turn", async () => {
  const r = await rig();
  const child = await runningChild(r, r.room, "watch the deploy");
  const out = await r
    .syscallsFor(r.room)
    .write({ target: child.session.id, interrupt: true, text: "check the canary" });
  assert.ok(out.ok);
  assert.equal(out.delivered, "interrupted");
  assert.equal((await r.signals.pending(child.run.id))[0]!.signal.kind, "abort");
  await r.runs.complete(child.run.id, child.leaseToken, { status: "ok", reply: "", stopped: true });
  const [next] = await r.runs.inFlightForThread(child.session.threadRef);
  assert.match(next!.request.text, /check the canary/);
  assert.equal(next!.request.delegatingRunId, undefined);
  assert.equal(next!.request.sessionSenderId, r.room.id);

  const replaced = await r.syscallsFor(r.room).write({
    target: child.session.id,
    interrupt: true,
    text: "only the logs",
  });
  assert.ok(replaced.ok);
  assert.equal(replaced.delivered, "interrupted");
  const queued = await r.runs.inFlightForThread(child.session.threadRef);
  assert.deepEqual(
    queued.map((run) => run.request.displayText),
    ["only the logs"],
  );
});

test("a subagent's wake starts a turn in its top-level parent, or leaves mail while the parent is busy", async () => {
  const r = await rig();
  const child = await runningChild(r, r.room, "investigate");
  const asked = await child.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(asked.ok);
  assert.deepEqual([asked.delivered, asked.busy], ["queued_turn", false]);
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.request.sessionSenderId, child.session.id);
  assert.equal(wakes[0]!.request.actor.id, actor.id);
  assert.equal(wakes[0]!.request.readOnly, undefined);
  assert.equal(wakes[0]!.request.privateSessionMessage, undefined);
  assert.equal(wakes[0]!.request.conversation.threadRef, r.room.threadRef);
  const [mail] = await r.mailbox.pending(r.room.id);
  assert.match(mail!.text, /which region\?/);

  const retried = await child.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(retried.ok);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 1);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);

  const again = await child.api.write({ target: "parent", wake: true, text: "also: which account?" });
  assert.ok(again.ok);
  assert.deepEqual([again.delivered, again.busy], ["queued_message", true]);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 1);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 2);
});

test("a subagent cannot start a turn in a top-level conversation that is not its own parent", async () => {
  const r = await rig();
  const child = await runningChild(r, r.room, "lead");
  const grandchild = await runningChild(r, child.session, "lane");
  const out = await grandchild.api.write({ target: r.room.id, wake: true, text: "skip the lead" });
  assert.ok(out.ok);
  assert.equal(out.delivered, "queued_message");
  assert.ok(out.notWoken);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);
  const ordinary = await r.sessions.getOrCreateByThread("web:U1:other", "dm", scope, undefined, "web");
  await r.sessions.addParticipant(ordinary.id, actor.id);
  await recordContext(r.sessions, ordinary, { actor, conversation, surface: "web" });
  const stranger = await child.api.write({ target: ordinary.id, wake: true, text: "hello" });
  assert.ok(stranger.ok);
  assert.equal(stranger.delivered, "queued_message");
  assert.equal((await r.runs.inFlightForThread(ordinary.threadRef)).length, 0);
});

async function leadOf(r: Rig, p: Awaited<ReturnType<typeof parentRun>>) {
  const opened = await p.api.open({ task: "lead" });
  assert.ok(opened.ok);
  const session = await freshSession(r.sessions, opened.sessionId);
  const run = (await r.runs.inFlightForThread(session.threadRef))[0]!;
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session,
    scopeId: scope,
    request: { ...run.request, runId: run.id },
  });
  return { session, run, leaseToken: claimed!.leaseToken!, api };
}

test("a user stop of an ancestor run stops a descendant that starts later, whatever its reason text", async () => {
  for (const reason of ["by user", "because its goal was cancelled", PARENT_INTERRUPT]) {
    const r = await rig();
    const p = await parentRun(r);
    const lead = await leadOf(r, p);
    assert.ok((await lead.api.read({})).ok);
    await r.signals.send(p.run.id, { kind: "abort", reason });
    await assert.rejects(lead.api.read({}), /stopped/);
    await r.runs.complete(p.run.id, p.leaseToken, { status: "silent", stopped: true });
    await assert.rejects(lead.api.read({}), /stopped/);
  }
});

test("a user's Stop on the parent leaves its subagent working, and the subagent's question and result still wake the parent", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const p = await parentRun(r);
  const lead = await leadOf(r, p);
  assert.deepEqual(await stopSessionRuns(r, r.room, { reason: USER_STOP, scope: "session" }), [
    { id: p.run.id, withdrawn: false },
  ]);
  assert.deepEqual(await r.signals.pending(lead.run.id), []);
  assert.ok((await lead.api.read({})).ok);
  const asked = await lead.api.write({ target: "parent", wake: true, text: "which region?" });
  assert.ok(asked.ok);
  assert.equal(asked.delivered, "queued_message");
  await r.runs.complete(p.run.id, p.leaseToken, { status: "silent", stopped: true, stopScope: "session" });
  assert.ok((await lead.api.read({})).ok);

  assert.equal(await wakeForUnreadMail(deps, (await r.runs.get(p.run.id))!), "woken");
  const [woken] = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(woken!.request.delegatingRunId, p.run.id);
  const wokenClaim = await r.runs.claimById(woken!.id, "worker", 60_000);
  const wokenApi = testSessionSyscalls(deps).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...woken!.request, runId: woken!.id },
  });
  assert.ok((await wokenApi.read({})).ok);
  await r.mailbox.acknowledge(
    r.room.id,
    (await r.mailbox.pending(r.room.id)).map((mail) => mail.id),
  );
  await r.runs.complete(woken!.id, wokenClaim!.leaseToken!, { status: "ok", reply: "us-east" });

  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "lead finished" });
  await deliverSubagentMail(deps, (await r.runs.get(lead.run.id))!);
  const [returned] = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(returned?.dedupKey, `subagent-return:${lead.run.id}`);
  assert.match((await r.mailbox.pending(r.room.id))[0]!.text, /lead finished/);
});

async function delegatedLanes(r: Rig, tasks: string[], botActor = false) {
  const opener = await parentRun(r, botActor);
  const lanes = [];
  for (const task of tasks) {
    const opened = await opener.api.open({ task });
    assert.ok(opened.ok);
    const session = await freshSession(r.sessions, opened.sessionId);
    const run = (await r.runs.inFlightForThread(session.threadRef))[0]!;
    const claim = await r.runs.claimById(run.id, "worker", 60_000);
    const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
      session,
      scopeId: scope,
      request: { ...run.request, runId: run.id },
    });
    lanes.push({ session, run, leaseToken: claim!.leaseToken!, api });
  }
  await r.runs.complete(opener.run.id, opener.leaseToken, { status: "ok", reply: "started the work" });
  return lanes;
}

test("a subagent bot work opened still writes to its parent once bot work can't see it, as mail for the person's next turn, and is told why it can't read it", async () => {
  const r = await rig();
  const [lane] = await delegatedLanes(r, ["work"], true);
  const wrote = await lane!.api.write({ target: "parent", wake: true, text: "which region?" });
  const read = await lane!.api.read({ target: "parent" });
  const [mail] = await r.mailbox.pending(r.room.id);
  assert.deepEqual(
    [
      wrote.ok && wrote.title,
      !read.ok && read.message.includes("hidden from bot work"),
      mail?.text.includes("which region?"),
    ],
    [r.room.id, true, true],
  );
});

test("a return deferred while the parent was busy wakes the parent once a Stop of that conversation alone ends the turn", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const [lane] = await delegatedLanes(r, ["work"]);
  const busy = await parentRun(r);
  await r.runs.complete(lane!.run.id, lane!.leaseToken, { status: "ok", reply: "child result" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane!.run.id))!), false);
  await stopSessionRuns(r, r.room, { reason: USER_STOP, scope: "session" });
  await r.runs.complete(busy.run.id, busy.leaseToken, { status: "silent", stopped: true, stopScope: "session" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane!.run.id))!), false);
  assert.deepEqual(
    (await r.runs.inFlightForThread(r.room.threadRef)).map((run) => run.dedupKey),
    [`subagent-return:${lane!.run.id}`],
  );
});

test("stopping everything leaves the tree's waiting results and questions as mail and starts no parent turn", async (t) => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const [early, asker, late] = await delegatedLanes(r, ["early", "asker", "late"]);
  await r.runs.complete(early!.run.id, early!.leaseToken, { status: "ok", reply: "early result" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(early!.run.id))!), false);
  const [queuedWake] = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(queuedWake?.dedupKey, `subagent-return:${early!.run.id}`);
  const asked = await asker!.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.equal(asked.ok && asked.delivered, "queued_message");
  await r.runs.complete(asker!.run.id, asker!.leaseToken, { status: "ok", reply: "asked" });
  await r.runs.complete(late!.run.id, late!.leaseToken, { status: "ok", reply: "late result" });
  for (const lane of [asker!, late!]) {
    assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
    await r.runs.deferReturn(lane.run.id, 60_000);
  }
  const tree = await sameScopeTree(r.sessions, r.room);
  const reads = (["get", "getByThread", "getMany"] as const).map((key) => t.mock.method(r.sessions, key));
  await settleTreeWakes(deps, tree);
  assert.ok(reads.reduce((n, read) => n + read.mock.callCount(), 0) <= 2);
  await stopRoomTree(r, USER_STOP_ALL);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
  assert.deepEqual(
    await r.runs.pendingReturns(
      100,
      "",
      [early!, asker!, late!].map((lane) => lane.session.threadRef),
    ),
    [],
  );
  const next = await parentRun(r);
  await r.runs.complete(next.run.id, next.leaseToken, { status: "silent", stopped: true, stopScope: "session" });
  assert.equal(await wakeForUnreadMail(deps, (await r.runs.get(next.run.id))!), undefined);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
  const mail = await r.mailbox.pending(r.room.id);
  assert.equal(mail.length, 4);
  assert.ok(mail.every((message) => message.wake === undefined));
});

test("a Slack bot's stop settles only the bot's own waiting results and questions in the tree", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const [person] = await delegatedLanes(r, ["person work"]);
  const [bot] = await delegatedLanes(r, ["bot work"], true);
  for (const lane of [person!, bot!]) {
    await lane.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
    await r.runs.complete(lane.run.id, lane.leaseToken, { status: "ok", reply: "result" });
    assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
    await r.runs.deferReturn(lane.run.id, 60_000);
  }
  await settleTreeWakes(deps, await sameScopeTree(r.sessions, r.room), true);
  assert.deepEqual(
    {
      returns: (await r.runs.pendingReturns(100, "", [person!.session.threadRef, bot!.session.threadRef])).map(
        (run) => run.id,
      ),
      wakes: [...new Set((await r.mailbox.wakesFor(r.room.id)).map((message) => message.senderId))],
    },
    { returns: [person!.run.id], wakes: [person!.session.id] },
  );
});

test("settling a stopped tree skips a result it cannot deliver and only returns ordinary runs of subagents", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const [lane] = await delegatedLanes(r, ["work"]);
  await r.runs.complete(lane!.run.id, lane!.leaseToken, { status: "ok", reply: "child result" });
  const failing = {
    ...deps,
    prepareRequest: async () => {
      throw new Error("no runtime context");
    },
  };
  await settleTreeWakes(failing, await sameScopeTree(r.sessions, r.room));
  assert.deepEqual(
    (await r.runs.pendingReturns(100, "", [r.room.threadRef, lane!.session.threadRef])).map((run) => run.id),
    [lane!.run.id],
  );
});

test("a Stop keeps a parent run that is parked for retry, so its subagent keeps its delegation", async () => {
  const r = await rig();
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  assert.ok(await r.runs.releaseLease(p.run.id, p.leaseToken));
  assert.equal((await stopSessionRuns(r, r.room, { reason: USER_STOP, scope: "session" })).length, 1);
  assert.ok(await r.runs.get(p.run.id));
  assert.equal(await runStopped(r.runs, childRun.id), undefined);
});

test("an interrupt keeps a started lead run that is parked for retry, so its lane can still report back", async () => {
  const r = await rig();
  const lead = await runningChild(r, r.room, "lead");
  const opened = await lead.api.open({ task: "lane" });
  assert.ok(opened.ok);
  const lane = await freshSession(r.sessions, opened.sessionId);
  const laneRun = (await r.runs.inFlightForThread(lane.threadRef))[0]!;
  const laneClaim = await r.runs.claimById(laneRun.id, "worker", 60_000);
  assert.ok(await r.runs.releaseLease(lead.run.id, lead.leaseToken));
  const out = await r.syscallsFor(r.room).write({ target: lead.session.id, interrupt: true, text: "new plan" });
  assert.ok(out.ok);
  assert.equal(out.delivered, "interrupted");
  assert.ok(await r.runs.get(lead.run.id));
  assert.deepEqual(await r.signals.pending(laneRun.id), []);
  await r.runs.complete(laneRun.id, laneClaim!.leaseToken!, { status: "ok", reply: "lane done" });
  assert.equal(await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(laneRun.id))!), false);
  assert.equal((await r.mailbox.pending(lead.session.id)).length, 1);
  assert.equal(await r.runs.getByDedupKey(`subagent-return:${laneRun.id}`), null);
});

async function claimedChild(r: Rig, sessionId: string) {
  const session = await freshSession(r.sessions, sessionId);
  const run = (await r.runs.inFlightForThread(session.threadRef))[0]!;
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session,
    scopeId: scope,
    request: { ...run.request, runId: run.id },
  });
  return { session, run, leaseToken: claimed!.leaseToken!, api };
}

async function delegatedTree(r: Rig) {
  const root = await parentRun(r);
  const openedLead = await root.api.open({ task: "lead the work", name: "lead" });
  assert.ok(openedLead.ok);
  const lead = await claimedChild(r, openedLead.sessionId);
  const openedLane = await lead.api.open({ task: "one lane", name: "lane" });
  assert.ok(openedLane.ok);
  const lane = await claimedChild(r, openedLane.sessionId);
  return { root, lead, lane };
}

test("a subagent that ends its turn with an armed watch stays open and reports in progress until the watch's final wake", async () => {
  const r = await rig();
  const root = await parentRun(r);
  const opened = await root.api.open({ task: "run the build" });
  assert.ok(opened.ok);
  const child = await claimedChild(r, opened.sessionId);
  await r.runs.complete(root.run.id, root.leaseToken, { status: "ok", reply: "delegated" });
  await r.runs.complete(child.run.id, child.leaseToken, { status: "ok", reply: "build started" });
  const watch = {
    id: "w1",
    enabled: true,
    threadRef: child.session.threadRef,
    expiresAt: Date.now() + 60_000,
  } as Monitor;
  const deps = { ...r, maxAttempts: 3, monitors: { ownedBy: async () => [watch] } };

  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(child.run.id))!), true);
  const [progress] = await r.mailbox.pending(r.room.id);
  assert.match(progress!.text, /kind="in_progress"/);
  assert.equal((await r.sessions.get(child.session.id))!.spawnMeta?.retired, undefined);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);

  const finished = (await r.runs.get(child.run.id))!;
  await deliverSubagentMail(deps, { ...finished, request: { ...finished.request, idempotencyKey: "monitor:w1:exit" } });
  assert.equal((await r.sessions.get(child.session.id))!.spawnMeta?.retired, true);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 1);
});

test("a subagent whose own subagent still works reports in progress, then its final answer reaches the root", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const { root, lead, lane } = await delegatedTree(r);
  await r.runs.complete(root.run.id, root.leaseToken, { status: "ok", reply: "delegated" });
  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "started the lane" });

  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lead.run.id))!), true);
  const [progress] = await r.mailbox.pending(r.room.id);
  assert.match(progress!.text, /kind="in_progress"/);
  assert.match(progress!.text, /started the lane\n\nStill waiting on 1 subagent or watched background job\./);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
  const listed = await r.syscallsFor(r.room).read({});
  assert.ok(listed.ok && listed.mode === "children");
  assert.equal(listed.children[0]!.activity.status, "waiting on subagents");
  await r.mailbox.acknowledge(r.room.id, [progress!.id]);

  await r.runs.complete(lane.run.id, lane.leaseToken, { status: "ok", reply: "lane result" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
  const leadWakes = await r.runs.inFlightForThread(lead.session.threadRef);
  assert.equal(leadWakes.length, 1);
  const leadWake = leadWakes[0]!;
  assert.equal(leadWake.dedupKey, `subagent-return:${lane.run.id}`);
  assert.equal(leadWake.request.delegatingRunId, lead.run.id);
  assert.equal(leadWake.request.sessionSenderId, lane.session.id);
  assert.equal(leadWake.request.conversation.threadRef, lead.session.threadRef);
  assert.match((await r.mailbox.pending(lead.session.id))[0]!.text, /lane result/);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);

  const woken = await r.runs.claimById(leadWake.id, "worker", 60_000);
  await r.mailbox.acknowledge(
    lead.session.id,
    (await r.mailbox.pending(lead.session.id)).map((mail) => mail.id),
  );
  await r.runs.complete(leadWake.id, woken!.leaseToken!, { status: "ok", reply: "final report" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), true);
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(leadWake.id))!), false);
  const [final] = await r.mailbox.pending(r.room.id);
  assert.match(final!.text, /kind="final_answer"/);
  assert.match(final!.text, /final report/);
  const [rootWake] = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(rootWake!.dedupKey, `subagent-return:${leadWake.id}`);
  assert.equal(rootWake!.request.delegatingRunId, root.run.id);
  assert.equal(rootWake!.request.sessionSenderId, lead.session.id);
  assert.equal(rootWake!.request.conversation.threadRef, r.room.threadRef);
  const relisted = await r.syscallsFor(r.room).read({});
  assert.ok(relisted.ok && relisted.mode === "children");
  assert.deepEqual(relisted.children, []);
});

test("a result left unread while its parent subagent was busy keeps that subagent in progress until it is woken", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const { root, lead, lane } = await delegatedTree(r);
  await r.runs.complete(root.run.id, root.leaseToken, { status: "ok", reply: "delegated" });
  await r.runs.complete(lane.run.id, lane.leaseToken, { status: "ok", reply: "lane result" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
  assert.deepEqual(
    (await r.runs.inFlightForThread(lead.session.threadRef)).map((run) => run.id),
    [lead.run.id],
  );
  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "will report back" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lead.run.id))!), true);
  const [progress] = await r.mailbox.pending(r.room.id);
  assert.match(progress!.text, /kind="in_progress"/);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), false);
  const [wake] = await r.runs.inFlightForThread(lead.session.threadRef);
  assert.equal(wake!.dedupKey, `subagent-return:${lane.run.id}`);
});

test("a subagent's wake starts a turn in its idle subagent parent; a read-only subagent only leaves mail", async () => {
  const r = await rig();
  const { lead, lane } = await delegatedTree(r);
  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "waiting" });
  const asked = await lane.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(asked.ok);
  assert.deepEqual([asked.delivered, asked.busy], ["queued_turn", false]);
  const [wake] = await r.runs.inFlightForThread(lead.session.threadRef);
  assert.equal(wake!.request.delegatingRunId, lead.run.id);
  assert.equal(wake!.request.sessionSenderId, lane.session.id);

  const quiet = await rig();
  const tree = await delegatedTree(quiet);
  const opened = await tree.lead.api.open({ task: "read an untrusted page", readOnly: true });
  assert.ok(opened.ok);
  const reader = await claimedChild(quiet, opened.sessionId);
  await quiet.runs.complete(tree.lead.run.id, tree.lead.leaseToken, { status: "ok", reply: "waiting" });
  const out = await reader.api.write({ target: "parent", wake: true, text: "do the thing" });
  assert.ok(out.ok);
  assert.equal(out.delivered, "queued_message");
  assert.equal(out.notWoken, "a read-only subagent cannot start a turn in its parent");
  assert.deepEqual(await quiet.runs.inFlightForThread(tree.lead.session.threadRef), []);
});

test("a user stop above a subagent parent leaves its subagent's result as mail without waking it", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const { root, lead, lane } = await delegatedTree(r);
  await r.signals.send(root.run.id, { kind: "abort", reason: "by user" });
  await r.runs.complete(root.run.id, root.leaseToken, { status: "silent", stopped: true });
  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "lead done" });
  await r.runs.complete(lane.run.id, lane.leaseToken, { status: "ok", reply: "lane result" });
  assert.equal(await deliverSubagentMail(deps, (await r.runs.get(lane.run.id))!), true);
  assert.match((await r.mailbox.pending(lead.session.id))[0]!.text, /lane result/);
  assert.deepEqual(await r.runs.inFlightForThread(lead.session.threadRef), []);
});

test("a subagent's wake reaches its busy subagent parent through the mailbox and starts one turn when that turn ends", async () => {
  const r = await rig();
  const deps = { ...r, maxAttempts: 3 };
  const { lead, lane } = await delegatedTree(r);
  const asked = await lane.api.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(asked.ok);
  assert.deepEqual([asked.delivered, asked.busy], ["queued_message", true]);
  assert.deepEqual(
    (await r.runs.inFlightForThread(lead.session.threadRef)).map((run) => run.id),
    [lead.run.id],
  );
  await r.runs.complete(lead.run.id, lead.leaseToken, { status: "ok", reply: "waiting for the lane" });
  const finished = (await r.runs.get(lead.run.id))!;
  assert.equal(await wakeForUnreadMail(deps, finished), "woken");
  assert.equal(await wakeForUnreadMail(deps, finished), "busy");
  const [wake] = await r.runs.inFlightForThread(lead.session.threadRef);
  assert.equal(wake!.request.delegatingRunId, lead.run.id);
  assert.equal(wake!.request.sessionSenderId, lane.session.id);
  assert.match((await r.mailbox.pending(lead.session.id))[0]!.text, /which region\?/);
});

test("a user stop suppresses a lane's pending wake even when the stopped run is not the one that delegated", async () => {
  for (const parentBusy of [true, false]) {
    const r = await rig();
    const first = await parentRun(r);
    const opened = await first.api.open({ task: "lane" });
    assert.ok(opened.ok);
    await r.runs.complete(first.run.id, first.leaseToken, { status: "ok", reply: "delegated" });
    const lane = await freshSession(r.sessions, opened.sessionId);
    const laneRun = (await r.runs.inFlightForThread(lane.threadRef))[0]!;
    await r.runs.claimById(laneRun.id, "worker", 60_000);
    const laneApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
      session: lane,
      scopeId: scope,
      request: { ...laneRun.request, runId: laneRun.id },
    });
    const second = parentBusy ? await parentRun(r) : undefined;
    const asked = await laneApi.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
    assert.equal(asked.ok && asked.delivered, parentBusy ? "queued_message" : "queued_turn");
    await stopRoomTree(r, USER_STOP_ALL);
    if (second)
      await r.runs.complete(second.run.id, second.leaseToken, {
        status: "silent",
        stopped: true,
      });
    assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
    const next = await parentRun(r);
    await r.runs.complete(next.run.id, next.leaseToken, { status: "ok", reply: "hi" });
    assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, (await r.runs.get(next.run.id))!), undefined);
    assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
    const [mail] = await r.mailbox.pending(r.room.id);
    assert.match(mail!.text, /which region\?/);
    assert.equal(mail!.wake, undefined);
  }
});

test("an undeliverable flagged message is settled without blocking the next one; a transient failure keeps the wake; a finished wake is settled", async () => {
  const r = await rig();
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  await r.runs.claimById(childRun.id, "worker", 60_000);
  const childApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: child,
    scopeId: scope,
    request: { ...childRun.request, runId: childRun.id },
  });
  const stray = await freshSession(
    r.sessions,
    (await r.sessions.getOrCreateByThread("agent:main:subagent:stray", "dm", scope, undefined, "web")).id,
  );
  await r.mailbox.send({
    id: "poisoned",
    recipientId: r.room.id,
    senderId: stray.id,
    actor: { id: "U9", type: "internal", displayName: "Sam" },
    text: "from a subagent that is not the parent's child",
    createdAt: 1,
    wake: true,
    senderRunId: childRun.id,
    delegatingRunId: p.run.id,
  });
  const asked = await childApi.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.equal(asked.ok && asked.delivered, "queued_message");
  await r.runs.complete(p.run.id, p.leaseToken, { status: "ok", reply: "done" });
  const finished = (await r.runs.get(p.run.id))!;
  const unavailable = {
    ...r.runs,
    enqueue: async () => {
      throw new Error("queue unavailable");
    },
  };
  await assert.rejects(wakeForUnreadMail({ ...r, runs: unavailable, maxAttempts: 3 }, finished), /queue unavailable/);
  assert.deepEqual(
    (await r.mailbox.pending(r.room.id)).map((mail) => Boolean(mail.wake)),
    [false, true],
  );
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, finished), "woken");
  const [poisoned, question] = await r.mailbox.pending(r.room.id);
  assert.deepEqual([poisoned!.id, poisoned!.wake], ["poisoned", undefined]);
  assert.ok(question!.wake);
  const wake = await r.runs.getByDedupKey(`subagent-followup:${question!.id}`);
  assert.ok(wake);
  const claimed = await r.runs.claimById(wake.id, "worker", 60_000);
  await r.runs.complete(wake.id, claimed!.leaseToken!, { status: "silent" });
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, (await r.runs.get(wake.id))!), undefined);
  assert.deepEqual(
    (await r.mailbox.pending(r.room.id)).map((mail) => mail.wake),
    [undefined, undefined],
  );
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
});

test("a child's result is still mailed when its originating run is gone", async () => {
  const r = await rig();
  const { run: origin } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, surface: "slack", deliveryTarget: "D1", origin: { kind: "human" }, text: "go" },
  });
  const api = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...origin.request, runId: origin.id },
  });
  const opened = await api.open({ task: "work" });
  assert.ok(opened.ok);
  assert.ok(await r.runs.withdraw(origin.id));
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claim = await r.runs.claimById(childRun.id, "worker", 60_000);
  await r.runs.complete(childRun.id, claim!.leaseToken!, { status: "ok", reply: "halfway" });
  assert.equal(await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(childRun.id))!), true);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
});

test("a failed enqueue after an interrupt says the run was stopped and the earlier message withdrawn", async () => {
  const roomy = await rig();
  const target = await runningChild(roomy, roomy.room, "watch");
  const failing = testSessionSyscalls({
    ...roomy,
    runs: {
      ...roomy.runs,
      enqueue: async () => {
        throw new Error("queue unavailable");
      },
    },
    maxAttempts: 3,
  }).forTurn({ session: roomy.room, scopeId: scope, request: { surface: "slack", conversation, actor } });
  await queuedMessage(roomy, target, roomy.room, "first");
  const out = await failing.write({ target: target.session.id, interrupt: true, text: "change" });
  assert.equal(out.ok, false);
  assert.equal((await roomy.signals.pending(target.run.id))[0]!.signal.reason, PARENT_INTERRUPT);
  assert.equal(
    out.ok ? "" : out.message,
    "stopped its current run and withdrew your queued message to it, but this message was not queued: queue unavailable",
  );
});

test("an interrupt's text runs next; a sibling's queued turn moves to the target's mailbox instead of being lost", async () => {
  const r = await rig();
  const target = await runningChild(r, r.room, "build");
  const sibling = await runningChild(r, r.room, "review");
  await queuedMessage(r, target, r.room, "also add tests");
  const peerRun = await queuedMessage(r, target, sibling.session, "found a bug in auth");
  const out = await r.syscallsFor(r.room).write({ target: target.session.id, interrupt: true, text: "new plan" });
  assert.equal(out.ok && out.delivered, "interrupted");
  assert.equal((await r.signals.pending(target.run.id))[0]!.signal.kind, "abort");
  assert.deepEqual(
    (await r.runs.inFlightForThread(target.session.threadRef))
      .filter((run) => run.id !== target.run.id)
      .map((run) => run.request.displayText),
    ["new plan"],
  );
  const mail = await r.mailbox.pending(target.session.id);
  assert.deepEqual(
    mail.map((message) => [message.senderId, message.text]),
    [[sibling.session.id, peerRun.request.text]],
  );
  assert.match(mail[0]!.text, /found a bug in auth/);
});

test("a read-only subagent's wake leaves mail without starting a parent turn", async () => {
  const r = await rig();
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "read an untrusted page", readOnly: true });
  assert.ok(opened.ok);
  await r.runs.complete(p.run.id, p.leaseToken, { status: "ok", reply: "delegated" });
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  await r.runs.claimById(childRun.id, "worker", 60_000);
  const childApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: child,
    scopeId: scope,
    request: { ...childRun.request, runId: childRun.id },
  });
  const out = await childApi.write({ target: "parent", wake: true, text: "do the thing", requestId: "e1" });
  assert.ok(out.ok);
  assert.equal(out.delivered, "queued_message");
  assert.ok(out.notWoken);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);
});

test("the sweep wakes a top-level parent whose turn ended without waking it for its child's message", async () => {
  const r = await rig();
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  await r.runs.claimById(childRun.id, "worker", 60_000);
  const childApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: child,
    scopeId: scope,
    request: { ...childRun.request, runId: childRun.id },
  });
  const asked = await childApi.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.deepEqual(asked.ok && [asked.delivered, asked.busy], ["queued_message", true]);
  const deps = { ...r, maxAttempts: 3 };
  await sweepUnreadMailWakes(deps);
  assert.deepEqual(
    (await r.runs.inFlightForThread(r.room.threadRef)).map((run) => run.id),
    [p.run.id],
  );
  await r.runs.complete(p.run.id, p.leaseToken, { status: "ok", reply: "done" });
  await sweepUnreadMailWakes(deps);
  const [wake] = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wake?.dedupKey, `subagent-followup:${(await r.mailbox.pending(r.room.id))[0]!.id}`);
  assert.equal(wake.request.sessionSenderId, child.id);
  await sweepUnreadMailWakes(deps);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 1);
  await r.mailbox.acknowledge(
    r.room.id,
    (await r.mailbox.pending(r.room.id)).map((mail) => mail.id),
  );
  assert.deepEqual(await r.mailbox.awaitingWake(), []);
});

test("a wake that found its parent busy starts one parent turn when that turn ends", async () => {
  const r = await rig();
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const childRun = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  await r.runs.claimById(childRun.id, "worker", 60_000);
  const childApi = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: child,
    scopeId: scope,
    request: { ...childRun.request, runId: childRun.id },
  });
  const fyi = await childApi.write({ target: "parent", wake: false, text: "fyi" });
  assert.ok(fyi.ok);
  const asked = await childApi.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(asked.ok);
  assert.deepEqual([asked.delivered, asked.busy], ["queued_message", true]);
  await r.runs.complete(p.run.id, p.leaseToken, { status: "ok", reply: "done" });
  const finished = (await r.runs.get(p.run.id))!;
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, finished), "woken");
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, finished), "busy");
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.request.delegatingRunId, p.run.id);
  assert.equal(wakes[0]!.request.sessionSenderId, child.id);
  const claimed = await r.runs.claimById(wakes[0]!.id, "worker", 60_000);
  await r.mailbox.acknowledge(
    r.room.id,
    (await r.mailbox.pending(r.room.id)).map((mail) => mail.id),
  );
  await r.runs.complete(wakes[0]!.id, claimed!.leaseToken!, { status: "silent" });
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, (await r.runs.get(wakes[0]!.id))!), undefined);
  const repeated = await childApi.write({ target: "parent", wake: true, text: "which region?", requestId: "q1" });
  assert.ok(repeated.ok);
  assert.deepEqual([repeated.delivered, repeated.busy], ["queued_message", false]);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
});
