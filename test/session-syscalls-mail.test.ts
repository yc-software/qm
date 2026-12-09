import { randomUUID } from "node:crypto";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { stopSessionTree, PARENT_INTERRUPT, ANCESTOR_STOP } from "../src/sessions/session-syscalls.ts";
import {
  deliverSubagentMail,
  renderSubagentMail,
  sweepUnreadMailWakes,
  wakeForUnreadMail,
} from "../src/sessions/subagent-mail.ts";
import { scopeId, type Conversation, type Principal, type Session } from "../src/types.ts";
import type { SessionStore } from "../src/sessions/session-store.ts";
import type { Run, RunStore } from "../src/runs/run-store.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { liveSubagentsNote } from "../src/sessions/subagent-status.ts";
import {
  actor,
  scope,
  conversation,
  type Rig,
  rig,
  recordContext,
  freshSession,
  parentRun,
  testSessionSyscalls,
} from "./support/session-syscalls.ts";

test("write refuses self, cross-scope, and nonparticipant targets", async () => {
  const r = await rig();
  const syscalls = r.syscallsFor(r.room);
  const self = await syscalls.write({ target: r.room.id, text: "hi" });
  assert.ok(!self.ok);
  const other = await r.sessions.getOrCreateByThread(
    "slack:dm:D2",
    "dm",
    scopeId("personal", "U2"),
    undefined,
    "slack",
  );
  const cross = await syscalls.write({ target: other.id, text: "hi" });
  assert.ok(!cross.ok);
  const sameScopeRoom = await r.sessions.getOrCreateByThread("web:U1:x", "dm", scope, undefined, "web");
  const nonSubagent = await syscalls.write({ target: sameScopeRoom.id, text: "hi" });
  assert.ok(!nonSubagent.ok);
  assert.match(nonSubagent.message, /participant/);
});

test("read lists children with status and renders a child's recent transcript", async () => {
  const r = await rig();
  const syscalls = r.syscallsFor(r.room);
  const opened = await syscalls.open({ task: "research callers", name: "research_callers" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const writer = { sessionId: child.id };
  await r.sessions.append(writer, { kind: "AgentMessage", text: "found 3 call sites" });

  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0]!.title, "research_callers");
  assert.equal(list.children[0]!.activity.status, "pending");
  assert.match(list.children[0]!.lastSaid ?? "", /3 call sites/);

  const transcript = await syscalls.read({ target: "research_callers" });
  assert.ok(transcript.ok && transcript.mode === "transcript");
  assert.match(transcript.rendered, /found 3 call sites/);
});

test("read reports each child's latest tool step, last outcome, live descendants and unread mail", async () => {
  const r = await rig();
  const syscalls = r.syscallsFor(r.room);
  const children = new Map<string, Session>();
  for (const name of ["worker", "finisher", "stopper", "blocked", "failer", "delegator"]) {
    const out = await syscalls.open({ task: `task for ${name}`, name });
    assert.ok(out.ok);
    children.set(name, await freshSession(r.sessions, out.sessionId));
  }
  const claim = async (name: string) => {
    const session = children.get(name);
    assert.ok(session);
    const [queued] = await r.runs.inFlightForThread(session.threadRef);
    assert.ok(queued);
    const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
    assert.ok(claimed?.leaseToken);
    return { session, run: queued, leaseToken: claimed.leaseToken };
  };
  const step = (run: { session: Session; run: Run }, callId: string, tool: string, body: Record<string, unknown>) =>
    r.sessions.append({ sessionId: run.session.id }, { kind: "ToolCall", tool, callId, turnId: run.run.id, body });
  const grandchildOf = async (parent: Session, name: string, request: OrchestratorInput) => {
    const grandchild = await r.sessions.getOrCreateByThread(
      `agent:main:subagent:${name}`,
      "dm",
      scope,
      undefined,
      "slack",
    );
    await r.sessions.setParentSession(grandchild.id, parent.id);
    await r.runs.enqueue({ sessionId: grandchild.threadRef, request });
  };
  const working = await claim("worker");
  await step(working, "c1", "execute", { purpose: "Running tests" });
  await step(working, "c2", "files", {});
  await grandchildOf(working.session, "grandchild", working.run.request);
  await r.mailbox.send({
    id: "fyi-1",
    recipientId: working.session.id,
    senderId: r.room.id,
    actor,
    text: "fyi",
    createdAt: Date.now(),
  });
  const finished = await claim("finisher");
  await step(finished, "f1", "execute", { purpose: "Writing the summary" });
  await r.runs.complete(finished.run.id, finished.leaseToken, { status: "ok", reply: "done" });
  const halted = await claim("stopper");
  await r.runs.complete(halted.run.id, halted.leaseToken, { status: "ok", reply: "", stopped: true });
  const blocked = await claim("blocked");
  await r.runs.complete(blocked.run.id, blocked.leaseToken, { status: "pending_approval" });
  const failed = await claim("failer");
  await r.runs.complete(failed.run.id, failed.leaseToken, { status: "failed", reason: "boom" });
  const delegated = await claim("delegator");
  await r.runs.complete(delegated.run.id, delegated.leaseToken, { status: "ok", reply: "handed off" });
  await grandchildOf(delegated.session, "delegated-grandchild", delegated.run.request);

  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  const byTitle = new Map(list.children.map((child) => [child.title, child.activity]));
  const running = byTitle.get("worker");
  assert.equal(running?.status, "running");
  assert.equal(running?.tool, "files", "the latest tool step names its tool");
  assert.equal(running?.purpose, "Running tests", "a step without a purpose keeps the latest stated purpose");
  assert.ok(running?.stepAgoMs !== undefined && running.stepAgoMs < 60_000);
  assert.equal(running?.unread, 1);
  assert.equal(running?.outcome, undefined, "a child with no finished run has no last outcome");
  assert.deepEqual(
    { status: byTitle.get("finisher")?.status, outcome: byTitle.get("finisher")?.outcome },
    { status: "idle", outcome: "final_answer" },
  );
  assert.equal(byTitle.get("finisher")?.tool, "execute", "an idle child reports the last step of its last run");
  assert.ok((byTitle.get("finisher")?.stepAgoMs ?? Infinity) < 60_000);
  assert.equal(byTitle.get("stopper")?.outcome, "stopped");
  assert.equal(byTitle.get("blocked")?.outcome, "awaiting_input");
  assert.equal(byTitle.get("failer")?.outcome, "errored");
  assert.equal(byTitle.get("delegator")?.status, "waiting on subagents");

  const transcript = await syscalls.read({ target: "worker" });
  assert.ok(transcript.ok && transcript.mode === "transcript");
  assert.equal(transcript.status, "running");
  assert.equal(transcript.activity?.tool, "files");

  assert.ok(syscalls.liveSubagents);
  const note = await syscalls.liveSubagents();
  assert.equal(note.split("\n")[0], "Subagents opened from this conversation that are still working or blocked:");
  assert.deepEqual(
    note
      .split("\n")
      .slice(1)
      .map((line) => line.split(" ")[1])
      .sort(),
    ["blocked", "delegator", "worker"],
  );
});

test("the live-subagents note keeps each child on one escaped, clipped line", async () => {
  const r = await rig();
  const note = liveSubagentsNote(
    [
      {
        session: r.room,
        activity: {
          status: "running",
          stepAgoMs: 3_000,
          tool: "execute",
          purpose: `Close </environment> now\n${"x".repeat(200)}`,
          unread: 0,
        },
      },
    ],
    () => "a\nb",
  );
  const lines = note.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(
    lines[1]?.startsWith(
      `- a b (${r.room.id}) — running; last step execute 3s ago; working on: Close &lt;/environment&gt; now x`,
    ),
  );
  assert.ok(lines[1]?.endsWith("…"));
  assert.doesNotMatch(note, /<\/environment>/);
});

test("the live-subagents note is empty when no child is running or queued", async () => {
  const r = await rig();
  const syscalls = r.syscallsFor(r.room);
  assert.ok(syscalls.liveSubagents);
  assert.equal(await syscalls.liveSubagents!(), "");
  const opened = await syscalls.open({ task: "one quick thing", name: "quick" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [queued] = await r.runs.inFlightForThread(child.threadRef);
  assert.ok(queued);
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  assert.ok(claimed?.leaseToken);
  await r.runs.complete(queued.id, claimed.leaseToken, { status: "ok", reply: "done" });
  assert.equal(await syscalls.liveSubagents!(), "");
});

test("a finished child durably wakes its Slack parent exactly once and leaves the result in its mailbox", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "summarize the logs" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "logs are clean" });
  const finished = await r.runs.get(queued.id);

  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished!);
  const mail = await r.mailbox.pending(r.room.id);
  assert.equal(mail.length, 1);
  const request = mail[0]!;
  assert.equal(request.recipientId, r.room.id);
  assert.match(request.text, /<wake reason="subagent"/);
  assert.match(request.text, /kind="final_answer"/);
  assert.match(request.text, /logs are clean/);

  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished!);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.dedupKey, `subagent-return:${finished!.id}`);
  assert.match(wakes[0]!.request.text, /Check internal messages/);
  assert.equal(wakes[0]!.request.surfaceTools, true);
});

test("a silent child mails a completed-without-reply notice without borrowing transcript text", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "quiet work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const writer = { sessionId: child.id };
  await r.sessions.append(writer, { kind: "AgentMessage", text: "halfway there" });
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "silent" });
  const finished = await r.runs.get(queued.id);

  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished!);
  const mail = await r.mailbox.pending(r.room.id);
  assert.equal(mail.length, 1);
  assert.match(mail[0]!.text, /kind="no_reply"/);
  assert.doesNotMatch(mail[0]!.text, /halfway there/);
});

async function answeredChild(
  r: Rig,
  result: Parameters<RunStore["complete"]>[2],
  open: { task: string; name?: string; persistent?: boolean } = { task: "check the logs" },
) {
  const syscalls = r.syscallsFor(r.room);
  const opened = await syscalls.open(open);
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  await r.sessions.append({ sessionId: child.id }, { kind: "AgentMessage", text: "the logs are clean" });
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, result);
  await deliverSubagentMail(
    { mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 },
    (await r.runs.get(queued.id))!,
  );
  return { syscalls, child };
}

test("a subagent retires after its final answer: hidden from the list, refused for new work, still readable by id", async () => {
  const r = await rig();
  const { syscalls, child } = await answeredChild(r, { status: "ok", reply: "logs are clean" });

  const mail = await syscalls.receive!(0);
  assert.equal(mail.length, 1);
  assert.match(mail[0]!.text, /kind="final_answer"/);

  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  assert.deepEqual(list.children, []);
  assert.equal(await syscalls.liveSubagents!(), "");

  const sent = await syscalls.write({ target: child.id, text: "one more thing", wake: true });
  assert.ok(!sent.ok);
  assert.deepEqual(await r.runs.inFlightForThread(child.threadRef), []);

  const transcript = await syscalls.read({ target: child.id });
  assert.ok(transcript.ok && transcript.mode === "transcript");
  assert.match(transcript.rendered, /the logs are clean/);
});

test("a subagent named like a retired one is the one a name reaches", async () => {
  const r = await rig();
  const { syscalls } = await answeredChild(r, { status: "ok", reply: "done" }, { task: "review", name: "reviewer" });
  const fresh = await syscalls.open({ task: "review again", name: "reviewer" });
  assert.ok(fresh.ok);
  const sent = await syscalls.write({ target: "reviewer", text: "also the tests", wake: true });
  assert.ok(sent.ok);
});

test("a silent subagent retires too", async () => {
  const r = await rig();
  const { syscalls } = await answeredChild(r, { status: "silent" });
  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  assert.deepEqual(list.children, []);
});

test("a persistent subagent stays open after its final answer and takes follow-ups", async () => {
  const r = await rig();
  const { syscalls, child } = await answeredChild(
    r,
    { status: "ok", reply: "logs are clean" },
    { task: "operate the logs", persistent: true },
  );
  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  assert.deepEqual(
    list.children.map((c) => c.sessionId),
    [child.id],
  );
  const sent = await syscalls.write({ target: child.id, text: "check again", wake: true });
  assert.ok(sent.ok);
  assert.equal(sent.delivered, "queued_turn");
});

test("a subagent that failed stays open so its parent can steer it", async () => {
  const r = await rig();
  const { syscalls, child } = await answeredChild(r, { status: "failed", reason: "boom" });
  const list = await syscalls.read({});
  assert.ok(list.ok && list.mode === "children");
  assert.deepEqual(
    list.children.map((c) => c.sessionId),
    [child.id],
  );
  const sent = await syscalls.write({ target: child.id, text: "try again", wake: true });
  assert.ok(sent.ok);
});

async function stoppedChildRun(r: Rig, said: string | undefined, result: Parameters<RunStore["complete"]>[2]) {
  const p = await parentRun(r);
  const opened = await p.api.open({ task: "trace the callers", name: "tracer" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  const writer = { sessionId: child.id, turnId: queued.id };
  await r.sessions.append({ sessionId: child.id }, { kind: "AgentMessage", text: "an older turn's reply" });
  const asked = await r.sessions.append(writer, { kind: "UserMessage", text: "trace the callers" });
  await r.runs.noteTurnUserSeq(queued.id, asked.seq);
  if (said) await r.sessions.append(writer, { kind: "AgentMessage", variant: "narration", text: said });
  await r.runs.complete(queued.id, claimed!.leaseToken!, result);
  return { parent: p, child, run: (await r.runs.get(queued.id))! };
}

test("a child stopped on its own mails its partial output and wakes its top-level parent", async () => {
  for (const stopScope of ["tree", "session", undefined] as const) {
    const r = await rig();
    const { parent, run } = await stoppedChildRun(r, "found 2 of 3 call sites so far", {
      status: "ok",
      reply: "",
      stopped: true,
      ...(stopScope ? { stopScope } : {}),
    });
    await r.runs.complete(parent.run.id, parent.leaseToken, { status: "ok", reply: "delegated" });
    await deliverSubagentMail({ ...r, maxAttempts: 3 }, run);
    const [mail] = await r.mailbox.pending(r.room.id);
    assert.match(mail!.text, /kind="stopped"/);
    assert.ok(mail!.text.includes(`Your subagent session "tracer" was stopped.`));
    assert.match(mail!.text, /<content>found 2 of 3 call sites so far<\/content>/);
    assert.deepEqual(
      (await r.runs.inFlightForThread(r.room.threadRef)).map((wake) => [wake.dedupKey, wake.request.displayText]),
      [[`subagent-return:${run.id}`, "Delegated task stopped"]],
    );
  }
});

test("a child stopped with its parent, or by its parent agent, leaves stopped mail without waking the parent", async () => {
  for (const stop of ["tree", "ancestor", "interrupt"] as const) {
    const r = await rig();
    const { parent, child, run } = await stoppedChildRun(r, undefined, { status: "silent" });
    const live = (await r.runs.enqueue({ sessionId: child.threadRef, request: run.request })).run;
    const claim = await r.runs.claimById(live.id, "w1", 60_000);
    if (stop === "tree") {
      await r.runs.complete(parent.run.id, parent.leaseToken, { status: "ok", reply: "delegated" });
      assert.ok(await stopSessionTree(r, r.room, "by user"));
      assert.equal((await r.signals.pending(live.id))[0]!.signal.scope, "ancestor");
    } else if (stop === "ancestor") {
      await r.signals.send(parent.run.id, { kind: "abort", reason: "by user" });
      await r.signals.send(live.id, { kind: "abort", reason: "by user" });
    } else {
      await r.runs.complete(parent.run.id, parent.leaseToken, { status: "ok", reply: "delegated" });
      assert.ok((await r.syscallsFor(r.room).write({ target: child.id, interrupt: true })).ok);
    }
    const stopScope = (await r.signals.pending(live.id))[0]!.signal.scope;
    await r.runs.complete(live.id, claim!.leaseToken!, {
      status: "silent",
      stopped: true,
      ...(stopScope ? { stopScope } : {}),
    });
    const deps = { ...r, maxAttempts: 3 };
    assert.equal(await deliverSubagentMail(deps, (await r.runs.get(live.id))!), true);
    const [mail] = await r.mailbox.pending(r.room.id);
    assert.match(mail!.text, /kind="stopped"/);
    const why = { tree: ` ${ANCESTOR_STOP}`, ancestor: "", interrupt: ` ${PARENT_INTERRUPT}` }[stop];
    assert.ok(mail!.text.includes(`was stopped${why}.`));
    assert.match(mail!.text, /<content>It stopped before saying anything\.<\/content>/);
    assert.deepEqual(
      (await r.runs.inFlightForThread(r.room.threadRef)).filter((wake) => wake.id !== parent.run.id),
      [],
    );
  }
});

test("a failed child's mail carries the failure reason and the last thing it said in that turn", async () => {
  const r = await rig();
  const { parent, child, run } = await stoppedChildRun(r, undefined, { status: "silent" });
  await r.runs.complete(parent.run.id, parent.leaseToken, { status: "ok", reply: "delegated" });
  const retry = (await r.runs.enqueue({ sessionId: child.threadRef, request: run.request })).run;
  const claim = await r.runs.claimById(retry.id, "w1", 60_000);
  const writer = { sessionId: child.id, turnId: retry.id };
  const asked = await r.sessions.append(writer, { kind: "UserMessage", text: "try again" });
  await r.runs.noteTurnUserSeq(retry.id, asked.seq);
  await r.sessions.append(writer, { kind: "AgentMessage", variant: "narration", text: "patched two of the files" });
  await r.runs.fail(retry.id, claim!.leaseToken!, "provider returned 500", { retry: false });
  await deliverSubagentMail({ ...r, maxAttempts: 3 }, (await r.runs.get(retry.id))!);
  const [mail] = await r.mailbox.pending(r.room.id);
  assert.match(mail!.text, /kind="errored"/);
  assert.ok(
    mail!.text.includes(
      "<content>provider returned 500\n\nLast output before the failure:\npatched two of the files</content>",
    ),
  );
  assert.doesNotMatch(mail!.text, /an older turn's reply/);
  assert.deepEqual(
    (await r.runs.inFlightForThread(r.room.threadRef)).map((wake) => wake.request.displayText),
    ["Delegated task failed"],
  );
});

test("stopped mail quotes only its own run's text that the whole parent audience can see, and forwards no files", async () => {
  const r = await rig();
  const other: Principal = { id: "U2", type: "internal", displayName: "Blair" };
  const both: Conversation = { ...conversation, audience: [actor, other] };
  await recordContext(r.sessions, r.room, { actor, conversation: both, surface: "slack", deliveryTarget: "D1" });
  await r.sessions.addParticipant(r.room.id, other.id);
  const { run: origin } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: {
      actor,
      conversation: both,
      surface: "slack",
      deliveryTarget: "D1",
      origin: { kind: "human" },
      text: "go",
    },
  });
  await r.runs.claimById(origin.id, "worker", 60_000);
  const opened = await testSessionSyscalls({ ...r, maxAttempts: 3 })
    .forTurn({ session: r.room, scopeId: scope, request: { ...origin.request, runId: origin.id } })
    .open({ task: "summarize", name: "summarizer" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  const writer = { sessionId: child.id, turnId: queued.id };
  const asked = await r.sessions.append(writer, { kind: "UserMessage", text: "summarize" });
  await r.runs.noteTurnUserSeq(queued.id, asked.seq);
  await r.sessions.append(writer, { kind: "AgentMessage", variant: "narration", text: "seen by both" });
  await r.sessions.append(writer, { kind: "AgentMessage", variant: "narration", text: "hidden from Blair" });
  await r.runs.complete(queued.id, claimed!.leaseToken!, {
    status: "ok",
    reply: "hidden from Blair",
    stopped: true,
    attachments: [{ name: "chart.png", blobId: "chart", mimetype: "image/png", sizeBytes: 1 }],
  });
  await r.sessions.append({ sessionId: child.id, turnId: randomUUID() }, { kind: "AgentMessage", text: "next turn" });
  const sessions = {
    ...r.sessions,
    visibleItems: async (...args: Parameters<SessionStore["visibleItems"]>) =>
      (await r.sessions.visibleItems(...args)).filter(
        (item) => args[1] !== other.id || item.text !== "hidden from Blair",
      ),
  };
  const deliveries = createDeliveryStore();
  await deliverSubagentMail({ ...r, sessions, deliveries, maxAttempts: 3 }, (await r.runs.get(queued.id))!);
  const [mail] = await r.mailbox.pending(r.room.id);
  assert.match(mail!.text, /<content>seen by both<\/content>/);
  assert.deepEqual(await deliveries.pending("slack"), []);
});

test("a detached child sends no mail; any in-scope session can still be read", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "detachable work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  await r.sessions.setParentSession(child.id, null);
  const queued = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  const claimed = await r.runs.claimById(queued.id, "w1", 60_000);
  await r.runs.complete(queued.id, claimed!.leaseToken!, { status: "ok", reply: "done alone" });
  const finished = await r.runs.get(queued.id);

  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished!);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);

  const read = await r.syscallsFor(r.room).read({ target: child.id });
  assert.ok(read.ok && read.mode === "transcript");
});

test("mail envelope attributes stay well-formed and machine-parseable when the title holds quotes", () => {
  const mail = renderSubagentMail({
    title: 'Poet "one" <b>',
    sessionId: "child-1",
    kind: "final_answer",
    body: "the poem",
  });
  const head = /^<wake reason="subagent" name="([^"]*)" sessionId="([^"]*)" kind="([^"]*)"/.exec(mail);
  assert.ok(head, "the first line matches the shape the web transcript parses");
  assert.equal(head[1], "Poet &quot;one&quot; &lt;b&gt;");
  assert.equal(head[2], "child-1");
  assert.equal(head[3], "final_answer");
});

test("session reads show a late joiner the history from before they joined", async () => {
  const r = await rig();
  const target = await r.sessions.getOrCreateByThread("web:private-old", "dm", scope);
  const writer = { sessionId: target.id };
  await r.sessions.append(writer, { kind: "AgentMessage", text: "written-before-membership" });
  await r.sessions.addParticipant(target.id, actor.id);
  const view = await r.syscallsFor(r.room).read({ target: target.id });
  assert.ok(view.ok && view.mode === "transcript");
  assert.match(view.rendered, /written-before-membership/);
});

test("child runs retain the managed roster and read-only floor", async () => {
  const r = await rig();
  const tool = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  }).forTurn({
    session: r.room,
    scopeId: scope,
    request: {
      surface: "web",
      actor,
      conversation,
      readOnly: true,
      scopeVersion: "roster-version",
      sessionParticipantIds: [actor.id],
    },
  });
  const out = await tool.open({ task: "inspect", readOnly: false });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  assert.equal(run!.request.readOnly, true);
  assert.equal(run!.request.scopeVersion, "roster-version");
  assert.deepEqual(run!.request.sessionParticipantIds, [actor.id]);
});

test("a notebook-only turn's subagent stays notebook-only, and so do later turns woken into it", async () => {
  const r = await rig();
  const deps = {
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  };
  const tidy = testSessionSyscalls(deps).forTurn({
    session: r.room,
    scopeId: scope,
    request: { surface: "cron", actor, conversation, memoryNotebookOnly: true },
  });
  const out = await tidy.open({ task: "check the notebook" });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  assert.equal(child.spawnMeta?.memoryNotebookOnly, true);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  assert.equal(run!.request.memoryNotebookOnly, true);
  const claimed = await r.runs.claimById(run!.id, "worker", 60_000);
  await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const conversationTurn = testSessionSyscalls(deps).forTurn({
    session: r.room,
    scopeId: scope,
    request: { surface: "web", actor, conversation },
  });
  const queued = await conversationTurn.write({ wake: true, target: child.id, text: "check again" });
  assert.ok(queued.ok);
  assert.equal((await r.runs.inFlightForThread(child.threadRef))[0]!.request.memoryNotebookOnly, true);
});

test("terminal children remain recoverable until their return is acknowledged", async () => {
  const r = await rig();
  const out = await r.syscallsFor(r.room).open({ task: "finish" });
  assert.ok(out.ok);
  const child = await freshSession(r.sessions, out.sessionId);
  const [queued] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(queued!.id, "worker", 30_000);
  await r.runs.complete(queued!.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  const [pending] = await r.runs.pendingReturns();
  assert.equal(pending!.id, queued!.id);
  let failed = false;
  await assert.rejects(
    deliverSubagentMail(
      {
        sessions: r.sessions,
        maxAttempts: 3,
        runs: r.runs,
        mailbox: {
          ...r.mailbox,
          send: async () => {
            failed = true;
            throw new Error("database unavailable");
          },
        },
      },
      pending!,
    ),
  );
  assert.equal(failed, true);
  assert.equal((await r.runs.pendingReturns()).length, 1);
  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, pending!);
  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, pending!);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 1);
  const wakes = await r.runs.inFlightForThread(r.room.threadRef);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.dedupKey, `subagent-return:${pending!.id}`);
  assert.match(wakes[0]!.request.text, /Check internal messages/);
  assert.equal(wakes[0]!.request.surfaceTools, true);
  await r.mailbox.acknowledge(r.room.id, [`subagent-mail-${pending!.id}`]);
  assert.equal(
    await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, pending!),
    true,
  );
  await r.runs.markReturned(pending!.id);
  assert.deepEqual(await r.runs.pendingReturns(), []);
  assert.deepEqual(await r.runs.inFlightForThread(r.room.threadRef), []);
});

test("adopting into a fresh web parent never delivers to the old parent's surface", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const destination = await r.sessions.getOrCreateByThread("web:U1:new-parent", "dm", scope, undefined, "slack");
  await r.sessions.setParentSession(child.id, destination.id);
  const [queued] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(queued!.id, "worker", 30_000);
  await r.runs.complete(queued!.id, claimed!.leaseToken!, { status: "ok", reply: "ready" });
  const finished = (await r.runs.get(queued!.id))!;
  await assert.rejects(
    deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished),
    /verified runtime context/,
  );
  await recordContext(r.sessions, destination, {
    actor,
    conversation: { ...conversation, threadRef: destination.threadRef },
    origin: { kind: "direct" },
    surface: "web",
    deliveryTarget: destination.threadRef,
  });
  await deliverSubagentMail({ mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3 }, finished);
  const [mail] = await r.mailbox.pending(destination.id);
  assert.equal(mail!.recipientId, destination.id);
  assert.equal((await r.mailbox.pending(r.room.id)).length, 0);
});

test("return pagination reaches later children while earlier returns remain blocked", async () => {
  const r = await rig();
  for (let i = 0; i < 105; i++) {
    const { run } = await r.runs.enqueue({
      sessionId: `agent:main:subagent:pending-${i}`,
      maxAttempts: 3,
      request: { actor, conversation, text: "finish", origin: { kind: "direct" } },
    });
    const claimed = await r.runs.claimById(run.id, "worker", 30_000);
    await r.runs.complete(run.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  }
  const first = await r.runs.pendingReturns(100);
  const next = await r.runs.pendingReturns(100, first.at(-1)!.id);
  assert.equal(first.length, 100);
  assert.equal(next.length, 5);
  assert.equal(new Set([...first, ...next].map((run) => run.id)).size, 105);
  assert.equal((await r.runs.pendingReturns(100, next.at(-1)!.id)).length, 0);
});

test("ordinary-session messages queue privately without steering an externally delivering turn", async () => {
  const r = await rig();
  const target = await r.sessions.getOrCreateByThread("web:U1:peer", "dm", scope);
  await r.sessions.addParticipant(target.id, actor.id);
  const original = {
    actor,
    conversation: { ...conversation, threadRef: target.threadRef },
    origin: { kind: "direct" as const },
    surface: "slack",
    deliveryTarget: "D-other",
    deliveryCandidates: [{ target: "D-other", label: "DM" }],
    surfaceTools: true,
    text: "original task",
  };
  await recordContext(r.sessions, target, original);
  const { run } = await r.runs.enqueue({ sessionId: target.threadRef, request: original });
  await r.runs.claimById(run.id, "worker", 60_000);
  const result = await r.syscallsFor(r.room).write({ target: target.id, text: "an intermediate update" });
  assert.ok(result.ok);
  assert.equal(result.delivered, "queued_message");
  assert.deepEqual(await r.signals.pending(run.id), []);
  assert.equal((await r.runs.inFlightForThread(target.threadRef)).length, 1);
  const [mail] = await r.mailbox.pending(target.id);
  assert.match(mail!.text, /an intermediate update/);
  const woken = await r.syscallsFor(r.room).write({ target: target.id, text: "wake", wake: true });
  assert.ok(woken.ok);
  assert.deepEqual([woken.delivered, woken.busy, woken.notWoken], ["queued_message", true, undefined]);
  assert.deepEqual(await r.signals.pending(run.id), []);
  assert.equal((await r.runs.inFlightForThread(target.threadRef)).length, 1);
});

async function webPeer(r: Rig, name: string, audience: Principal[] = [actor]): Promise<Session> {
  const peer = await r.sessions.getOrCreateByThread(`web:U1:${name}`, "dm", scope, undefined, "web");
  await r.sessions.updateTitle(peer.id, name);
  await r.sessions.addParticipant(peer.id, actor.id);
  return recordContext(r.sessions, peer, {
    actor,
    conversation: { kind: "dm", threadRef: peer.threadRef, audience },
    surface: "web",
    deliveryTarget: `web-${name}`,
  });
}

function peerApi(r: Rig, session: Session, extra: Partial<OrchestratorInput> = {}) {
  return testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session,
    scopeId: scope,
    request: {
      surface: "web",
      actor,
      conversation: { kind: "dm", threadRef: session.threadRef, audience: [actor] },
      ...extra,
    },
  });
}

test("a message to an idle peer conversation wakes it once, on the recipient's own context", async () => {
  const r = await rig();
  const sender = await webPeer(r, "planner");
  const target = await webPeer(r, "builder");
  const sent = await peerApi(r, sender).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "please pick up the migration",
    requestId: "handoff",
  });
  assert.ok(sent.ok);
  assert.deepEqual([sent.delivered, sent.busy], ["queued_turn", false]);
  const [wake] = await r.runs.inFlightForThread(target.threadRef);
  assert.ok(wake);
  const [mail] = await r.mailbox.pending(target.id);
  assert.equal(wake.dedupKey, `subagent-followup:${mail!.id}`);
  assert.deepEqual([mail!.wake, mail!.peerDepth], [true, 1]);
  assert.match(mail!.text, /please pick up the migration/);
  assert.equal(wake.request.conversation.threadRef, target.threadRef);
  assert.equal(wake.request.deliveryTarget, "web-builder");
  assert.equal(wake.request.sessionSenderId, sender.id);
  assert.equal(wake.request.sessionMessageDepth, 1);
  assert.equal(wake.request.origin.kind, "automation");

  const retried = await peerApi(r, sender).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "please pick up the migration",
    requestId: "handoff",
  });
  assert.ok(retried.ok);
  assert.equal((await r.runs.inFlightForThread(target.threadRef)).length, 1);
  assert.equal((await r.mailbox.pending(target.id)).length, 1);
});

test("a busy peer reads the message at its next step, or is woken once if its turn ends first", async () => {
  const r = await rig();
  const sender = await webPeer(r, "planner");
  const target = await webPeer(r, "builder");
  const busyTurn = async () => {
    const { run } = await r.runs.enqueue({
      sessionId: target.threadRef,
      request: { actor, conversation, surface: "web", origin: { kind: "human" }, text: "working" },
    });
    const claimed = await r.runs.claimById(run.id, "worker", 60_000);
    return { run, leaseToken: claimed!.leaseToken! };
  };
  const first = await busyTurn();
  const read = await peerApi(r, sender).write({ peer: true, wake: true, target: target.id, text: "fyi one" });
  assert.ok(read.ok);
  assert.deepEqual([read.delivered, read.busy, read.notWoken], ["queued_message", true, undefined]);
  assert.deepEqual(
    (await r.runs.inFlightForThread(target.threadRef)).map((run) => run.id),
    [first.run.id],
  );
  const delivered = await peerApi(r, target).receive!(0);
  assert.deepEqual(
    delivered.map((mail) => mail.peerDepth),
    [1],
  );
  await r.mailbox.acknowledge(
    target.id,
    delivered.map((mail) => mail.id),
  );
  await r.runs.complete(first.run.id, first.leaseToken, { status: "ok", reply: "done" });
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, (await r.runs.get(first.run.id))!), undefined);
  assert.deepEqual(await r.runs.inFlightForThread(target.threadRef), []);

  const second = await busyTurn();
  const unread = await peerApi(r, sender).write({ peer: true, wake: true, target: target.id, text: "fyi two" });
  assert.ok(unread.ok);
  await r.runs.complete(second.run.id, second.leaseToken, { status: "ok", reply: "done" });
  assert.equal(await wakeForUnreadMail({ ...r, maxAttempts: 3 }, (await r.runs.get(second.run.id))!), "woken");
  const [wake] = await r.runs.inFlightForThread(target.threadRef);
  assert.equal(wake?.request.sessionSenderId, sender.id);
  assert.equal(wake.request.conversation.threadRef, target.threadRef);
});

test("wake:false from an untitled conversation leaves attributed FYI mail and starts nothing", async () => {
  const r = await rig();
  const untitled = await r.sessions.getOrCreateByThread("web:U1:untitled", "dm", scope, undefined, "web");
  await r.sessions.addParticipant(untitled.id, actor.id);
  const sender = await recordContext(r.sessions, untitled, {
    actor,
    conversation: { kind: "dm", threadRef: untitled.threadRef, audience: [actor] },
    surface: "web",
  });
  const target = await webPeer(r, "builder");
  const fyi = await peerApi(r, sender).write({ peer: true, wake: false, target: target.id, text: "fyi" });
  assert.ok(fyi.ok);
  assert.deepEqual([fyi.delivered, fyi.busy, fyi.notWoken], ["queued_message", false, undefined]);
  assert.deepEqual(await r.runs.inFlightForThread(target.threadRef), []);
  const [mail] = await r.mailbox.pending(target.id);
  assert.deepEqual([mail!.wake, mail!.peerDepth], [undefined, undefined]);
  assert.ok(mail!.text.startsWith(`<subagent-message from="Untitled" fromSessionId="${sender.id}">`));
});

test("the restart sweep recovers a peer wake whose recipient was busy, once", async () => {
  const r = await rig();
  const sender = await webPeer(r, "planner");
  const target = await webPeer(r, "builder");
  const { run } = await r.runs.enqueue({
    sessionId: target.threadRef,
    request: { actor, conversation, surface: "web", origin: { kind: "human" }, text: "working" },
  });
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const sent = await peerApi(r, sender, { sessionMessageDepth: 3 }).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "handoff",
  });
  assert.ok(sent.ok);
  assert.equal(sent.busy, true);
  const deps = { ...r, maxAttempts: 3 };
  await sweepUnreadMailWakes(deps);
  assert.deepEqual(
    (await r.runs.inFlightForThread(target.threadRef)).map((queued) => queued.id),
    [run.id],
  );
  await r.runs.complete(run.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
  await sweepUnreadMailWakes(deps);
  await sweepUnreadMailWakes(deps);
  const wakes = await r.runs.inFlightForThread(target.threadRef);
  assert.equal(wakes.length, 1);
  const [mail] = await r.mailbox.pending(target.id);
  assert.equal(wakes[0]!.dedupKey, `subagent-followup:${mail!.id}`);
  assert.equal(wakes[0]!.request.sessionSenderId, sender.id);
  assert.equal(wakes[0]!.request.sessionMessageDepth, 4);
});

test("peer wakes stop after a chain of eight, and read-only or private turns only leave mail", async () => {
  const r = await rig();
  const sender = await webPeer(r, "planner");
  const target = await webPeer(r, "builder");
  const capped = await peerApi(r, sender, { sessionMessageDepth: 8 }).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "ping",
  });
  assert.ok(capped.ok);
  assert.equal(capped.delivered, "queued_message");
  assert.match(capped.notWoken ?? "", /8 conversations already woke each other in a row/);
  const readOnly = await peerApi(r, sender, { readOnly: true }).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "ping",
  });
  assert.ok(readOnly.ok);
  assert.match(readOnly.notWoken ?? "", /read-only turn cannot start work/);
  const privateTurn = await peerApi(r, sender, { privateSessionMessage: true, sessionMessageDepth: 1 }).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "ping",
  });
  assert.ok(privateTurn.ok);
  assert.match(privateTurn.notWoken ?? "", /private turn/);
  assert.deepEqual(await r.runs.inFlightForThread(target.threadRef), []);
  assert.deepEqual(await r.mailbox.awaitingWake(), []);
  assert.equal((await r.mailbox.pending(target.id)).length, 3);
  const last = await peerApi(r, sender, { sessionMessageDepth: 7 }).write({
    peer: true,
    wake: true,
    target: target.id,
    text: "pong",
  });
  assert.ok(last.ok);
  assert.equal(last.delivered, "queued_turn");
  assert.equal((await r.runs.inFlightForThread(target.threadRef))[0]!.request.sessionMessageDepth, 8);
});

test("read-only callers cannot steer writable children and preserve the floor when queuing", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(run!.id, "worker", 60_000);
  const api = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, readOnly: true },
  });
  const refused = await api.write({ wake: true, target: child.id, text: "change things" });
  assert.ok(refused.ok);
  assert.deepEqual(await r.signals.pending(run!.id), []);
  await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: "finished" });
  const queued = await api.write({ wake: true, target: child.id, text: "inspect only" });
  assert.ok(queued.ok);
  assert.equal((await r.runs.inFlightForThread(child.threadRef))[0]!.request.readOnly, true);
});

test("a notebook-only turn cannot start work in or interrupt a session that isn't notebook-only", async () => {
  const r = await rig();
  const deps = {
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  };
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const ordinary = await freshSession(r.sessions, opened.sessionId);
  const [run] = await r.runs.inFlightForThread(ordinary.threadRef);
  const claimed = await r.runs.claimById(run!.id, "worker", 60_000);
  const tidy = testSessionSyscalls(deps).forTurn({
    session: r.room,
    scopeId: scope,
    request: { surface: "cron", actor, conversation, memoryNotebookOnly: true },
  });
  const interrupted = await tidy.write({ interrupt: true, target: ordinary.id });
  assert.ok(!interrupted.ok);
  assert.match(interrupted.message, /notebook-only/);
  const steered = await tidy.write({ wake: true, target: ordinary.id, text: "change things" });
  assert.ok(steered.ok);
  assert.equal(steered.delivered, "queued_message");
  assert.deepEqual(await r.signals.pending(run!.id), []);
  await r.runs.complete(run!.id, claimed!.leaseToken!, { status: "ok", reply: "finished" });
  const woken = await tidy.write({ wake: true, target: ordinary.id, text: "change things" });
  assert.ok(woken.ok);
  assert.equal(woken.delivered, "queued_message");
  assert.match(woken.notWoken ?? "", /notebook-only/);
  assert.deepEqual(await r.runs.inFlightForThread(ordinary.threadRef), []);
  const own = await tidy.open({ task: "check the notebook" });
  assert.ok(own.ok);
  const child = await freshSession(r.sessions, own.sessionId);
  const [childRun] = await r.runs.inFlightForThread(child.threadRef);
  const childClaim = await r.runs.claimById(childRun!.id, "worker", 60_000);
  await r.runs.complete(childRun!.id, childClaim!.leaseToken!, { status: "ok", reply: "done" });
  const again = await tidy.write({ wake: true, target: child.id, text: "check again" });
  assert.ok(again.ok);
  assert.equal((await r.runs.inFlightForThread(child.threadRef))[0]!.request.memoryNotebookOnly, true);
});

test("writes revalidate access even while a target is running", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  await r.runs.claimById(run!.id, "worker", 60_000);
  const api = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
    authorize: async (session) => session.id !== child.id,
  }).forTurn({ session: r.room, scopeId: scope, request: { actor, conversation } });
  assert.equal((await api.write({ target: child.id, text: "hello" })).ok, false);
  assert.deepEqual(await r.signals.pending(run!.id), []);
});

test("a refused helper start names who was refused where", async () => {
  const r = await rig();
  const api = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
    authorize: async () => false,
  }).forTurn({ session: r.room, scopeId: scope, request: { actor, conversation } });
  const opened = await api.open({ task: "work" });
  assert.equal(opened.ok, false);
  const message = opened.ok ? "" : opened.message;
  assert.ok(message.includes(actor.id) && message.includes(scope), message);
});

test("a finished child still reaches a parent whose audience grew while it ran", async () => {
  let grown = false;
  const prepareRequest = async (request: OrchestratorInput) =>
    grown
      ? {
          ...request,
          conversation: { ...request.conversation, audience: [actor, { id: "new-member", type: "internal" as const }] },
        }
      : request;
  const r = await rig({ prepareRequest });
  const opened = await r.syscallsFor(r.room).open({ task: "private research" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const item = await r.sessions.append({ sessionId: child.id }, { kind: "AgentMessage", text: "private result" });
  const [run] = await r.runs.inFlightForThread(child.threadRef);
  const claimed = await r.runs.claimById(run!.id, "worker", 60_000);
  await r.runs.complete(run!.id, claimed!.leaseToken!, {
    status: "ok",
    reply: "private result",
    sourceAssistantEntrySeq: item.seq,
  });
  grown = true;
  await deliverSubagentMail(
    { mailbox: r.mailbox, sessions: r.sessions, runs: r.runs, maxAttempts: 3, prepareRequest },
    (await r.runs.get(run!.id))!,
  );
  assert.ok(await r.runs.getByDedupKey(`subagent-return:${run!.id}`));
  const received = await r.syscallsFor(r.room).receive!();
  assert.equal(received.length, 1);
  assert.match(received[0]!.text, /private result/);
  const joined = testSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: {
      surface: "slack",
      conversation: { ...conversation, audience: [actor, { id: "new-member", type: "internal" }] },
      actor,
      deliveryTarget: "D1",
      timezone: "America/Los_Angeles",
    },
  });
  assert.equal((await joined.receive!()).length, 1);
});

test("private session replies stay read-only, queue behind running work, and do not return to a parent", async () => {
  const r = await rig();
  const opened = await r.syscallsFor(r.room).open({ task: "work" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  const initial = (await r.runs.inFlightForThread(child.threadRef))[0]!;
  assert.equal(initial.request.origin.kind, "automation");
  await r.runs.claimById(initial.id, "worker", 30_000);
  const factory = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  });
  const privateCaller = factory.forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, readOnly: true, privateSessionMessage: true, sessionMessageDepth: 1 },
  });
  assert.equal((await privateCaller.open({ task: "escape" })).ok, false);
  assert.equal((await privateCaller.write({ target: child.id, interrupt: true })).ok, false);
  const sent = await privateCaller.write({ target: child.id, text: "Here is the answer" });
  assert.ok(sent.ok);
  assert.equal(sent.delivered, "queued_message");
  assert.equal((await r.signals.pending(initial.id)).length, 0);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 1);
  assert.equal((await r.mailbox.pending(child.id)).length, 1);
  const woken = await privateCaller.write({ target: child.id, text: "wake", wake: true });
  assert.ok(woken.ok);
  assert.match(woken.notWoken ?? "", /private turn/);
  assert.equal((await r.runs.inFlightForThread(child.threadRef)).length, 1);
  assert.equal((await r.mailbox.pending(child.id)).length, 2);
  const exhausted = factory.forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, readOnly: true, privateSessionMessage: true, sessionMessageDepth: 8 },
  });
  assert.equal((await exhausted.write({ target: child.id, text: "loop" })).ok, false);
});

test("session tools cannot bypass swarm worker admission or message budgets", async () => {
  const r = await rig();
  const worker = await r.sessions.getOrCreateByThread("swarm:root:worker", "dm", scope);
  await r.sessions.addParticipant(worker.id, actor.id);
  assert.equal((await r.syscallsFor(worker).open({ task: "escape" })).ok, false);
  assert.equal((await r.syscallsFor(worker).write({ target: r.room.id, text: "escape" })).ok, false);
  assert.equal((await r.syscallsFor(r.room).write({ target: worker.id, text: "escape" })).ok, false);
  const factory = testSessionSyscalls({
    mailbox: r.mailbox,
    sessions: r.sessions,
    runs: r.runs,
    signals: r.signals,
    steerRun: r.steerRun,
    advisoryLock: r.advisoryLock,
    maxAttempts: 3,
  });
  const rootNotification = factory.forTurn({
    session: r.room,
    scopeId: scope,
    request: { actor, conversation, swarm: { swarmId: "root", messageId: "message", recipientId: "root" } },
  });
  assert.equal((await rootNotification.open({ task: "escape" })).ok, false);
});

test("retrying open after an uncertain enqueue recovers one child and rejects a changed request", async (t) => {
  const r = await rig();
  const enqueue = r.runs.enqueue.bind(r.runs);
  let loseReceipt = true;
  t.mock.method(r.runs, "enqueue", async (input: Parameters<RunStore["enqueue"]>[0]) => {
    const result = await enqueue(input);
    if (loseReceipt) {
      loseReceipt = false;
      throw new Error("lost receipt");
    }
    return result;
  });
  const input = { task: "one delegation", requestId: "stable-call" };
  assert.equal((await r.syscallsFor(r.room).open(input)).ok, false);
  const retry = await r.syscallsFor(r.room).open(input);
  assert.ok(retry.ok);
  const children = await r.sessions.childrenOf(r.room.id);
  assert.equal(children.length, 1);
  assert.equal(retry.sessionId, children[0]!.id);
  assert.equal((await r.runs.inFlightForThread(children[0]!.threadRef)).length, 1);
  assert.equal((await r.syscallsFor(r.room).open({ ...input, task: "different work" })).ok, false);
});

test("retrying an unqueued child preserves detachment", async (t) => {
  const r = await rig();
  const enqueue = r.runs.enqueue.bind(r.runs);
  let fail = true;
  t.mock.method(r.runs, "enqueue", async (input: Parameters<RunStore["enqueue"]>[0]) => {
    if (fail) {
      fail = false;
      throw new Error("queue unavailable");
    }
    return enqueue(input);
  });
  const input = { requestId: "recover-detached", task: "work" };
  assert.equal((await r.syscallsFor(r.room).open(input)).ok, false);
  const [child] = await r.sessions.childrenOf(r.room.id);
  assert.ok(child);
  await r.sessions.setParentSession(child.id, null);
  const retry = await r.syscallsFor(r.room).open(input);
  assert.ok(retry.ok);
  assert.equal(retry.sessionId, child.id);
  assert.equal((await r.sessions.get(child.id))?.parentSessionId ?? null, null);
});

test("rejecting a quarantined bot ask marks it answered while acknowledge keeps it pending", async () => {
  const r = await rig();
  const baseAsk = {
    callerSessionId: "s-caller",
    callerScopeId: scopeId("personal", "U_ALICE"),
    callerLabel: "Alice",
    callerActorId: "U_ALICE",
    callerAudienceIds: ["u_alice"],
    targetPersonaId: "p-fin",
    targetPersonaName: "Finance Bot",
    crossOwner: true,
    question: "Q4 numbers?",
  };
  await r.mailbox.send({
    id: "ask-ack",
    recipientId: r.room.id,
    senderId: "s-caller",
    actor: { id: "U_ALICE", displayName: "Alice", type: "internal" },
    text: "ask ack",
    createdAt: Date.now(),
    botAsk: { ...baseAsk, askId: "ask-ack" },
  });
  await r.mailbox.send({
    id: "ask-rej",
    recipientId: r.room.id,
    senderId: "s-caller",
    actor: { id: "U_ALICE", displayName: "Alice", type: "internal" },
    text: "ask rej",
    createdAt: Date.now() + 1,
    botAsk: { ...baseAsk, askId: "ask-rej" },
  });
  assert.equal((await r.mailbox.unansweredBotAsks(r.room.id)).length, 2);
  await r.mailbox.acknowledge(r.room.id, ["ask-ack"]);
  assert.deepEqual(
    (await r.mailbox.unansweredBotAsks(r.room.id)).map((row) => row.id),
    ["ask-ack", "ask-rej"],
  );
  await r.mailbox.reject(r.room.id, "ask-rej");
  assert.deepEqual(
    (await r.mailbox.unansweredBotAsks(r.room.id)).map((row) => row.id),
    ["ask-ack"],
  );
  assert.ok((await r.mailbox.get("ask-rej"))?.botAsk?.answeredAt);
});

test("bounded verifyBotReply retries drop a stuck reply, reopen the ask, notify, and unblock later wakes", async () => {
  const r = await rig();
  const sender = await r.sessions.getOrCreateByThread("web:U2:pin", "dm", scopeId("personal", "U2"), undefined, "web");
  const opened = await r.syscallsFor(r.room).open({ task: "bg", name: "child_unblock" });
  assert.ok(opened.ok);
  const child = await freshSession(r.sessions, opened.sessionId);
  await r.mailbox.send({
    id: "ask-stuck",
    recipientId: sender.id,
    senderId: r.room.id,
    actor: { id: "U1", displayName: "Alice", type: "internal" },
    text: "ask stuck",
    createdAt: Date.now(),
    botAsk: {
      askId: "ask-stuck",
      callerSessionId: r.room.id,
      callerScopeId: scope,
      callerLabel: "private chat",
      callerActorId: "U1",
      callerAudienceIds: ["u1"],
      targetPersonaId: "p-fin",
      targetPersonaName: "Finance Bot",
      crossOwner: true,
      question: "Q4 numbers?",
    },
  });
  await r.mailbox.markBotAskAnswered(sender.id, "ask-stuck");
  await r.mailbox.send({
    id: "reply-ask-stuck",
    recipientId: r.room.id,
    senderId: sender.id,
    actor: { id: "U1", displayName: "Alice", type: "internal" },
    text: "reply",
    createdAt: Date.now() + 1,
    wake: true,
    botReply: { askId: "ask-stuck", fromPersonaId: "p-fin", fromPersonaName: "Finance Bot" },
  });
  await r.mailbox.send({
    id: "later-wake",
    recipientId: r.room.id,
    senderId: child.id,
    actor: { id: "U1", displayName: "Alice", type: "internal" },
    text: "later result",
    createdAt: Date.now() + 2,
    wake: true,
  });
  const failed: Array<{ id: string; reason: string }> = [];
  const deps = {
    sessions: r.sessions,
    runs: r.runs,
    mailbox: r.mailbox,
    signals: r.signals,
    advisoryLock: r.advisoryLock,
    maxAttempts: 2,
    verifyBotReply: async () => {
      throw new Error("directory unavailable");
    },
    onBotReplyFailed: async (
      _tenant: unknown,
      parent: Session,
      msg: { id: string; senderId: string; createdAt: number; botReply?: { askId: string } },
      reason: string,
      reopen: boolean,
    ) => {
      failed.push({ id: msg.id, reason });
      if (reopen && msg.botReply) {
        await r.mailbox.delete(parent.id, msg.id, msg.createdAt);
        await r.mailbox.reopenBotAsk(msg.senderId, msg.botReply.askId);
        await r.mailbox.send({
          id: msg.id,
          recipientId: parent.id,
          senderId: msg.senderId,
          actor: { id: "U1", displayName: "Alice", type: "internal" },
          text: "replacement reply",
          createdAt: msg.createdAt + 100,
          wake: true,
          botReply: { askId: msg.botReply.askId, fromPersonaId: "p-fin", fromPersonaName: "Finance Bot" },
        });
      }
    },
  };
  await sweepUnreadMailWakes(deps);
  assert.equal((await r.mailbox.get("reply-ask-stuck"))?.verifyAttempts, 1);
  assert.equal((await r.mailbox.get("reply-ask-stuck"))?.consumed, undefined);
  assert.equal(failed.length, 0);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 0);

  await sweepUnreadMailWakes(deps);
  const replacement = await r.mailbox.get("reply-ask-stuck");
  assert.equal(replacement?.text, "replacement reply");
  assert.equal(replacement?.wake, true);
  assert.equal(failed.length, 1);
  assert.match(failed[0]!.reason, /after 2 attempts.*directory unavailable/);
  const reopened = await r.mailbox.get("ask-stuck");
  assert.equal(reopened?.consumed, undefined);
  assert.equal(reopened?.botAsk?.answeredAt, undefined);
  assert.equal((await r.runs.inFlightForThread(r.room.threadRef)).length, 1);
});
