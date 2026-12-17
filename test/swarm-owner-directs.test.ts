import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { swarmFixture } from "./support/swarm-fixture.ts";
import { testTenant } from "./support/test-tenant.ts";
import { errMessage } from "../src/util/errors.ts";

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "accepted",
    (error: unknown) => errMessage(error),
  );
const refused = "only the person who started this swarm can send or spawn work; its workers run as them";

async function sharedSwarm() {
  const f = await swarmFixture({ channel: "C1" });
  if (f.caller.kind !== "agent") throw new Error("wrong caller");
  await f.sessions.addParticipant(f.root.id, "bob");
  const [worker] = await f.service.spawn(f.caller, { requestId: "initial", text: "alice's work" });
  await f.runs.complete(f.caller.claims.runId!, f.caller.claims.runLeaseToken!, { status: "ok", reply: "idle" });
  await f.service.sweep();
  return { ...f, worker: worker! };
}

const runsWith = async (f: Awaited<ReturnType<typeof sharedSwarm>>, text: string) =>
  (await f.runs.list())
    .filter((run) => run.request.text.includes(text))
    .map((run) => [run.sessionId, run.request.actor.id]);

test("another participant's turn cannot send, assign goals to or spawn workers in a person's swarm", async () => {
  const f = await sharedSwarm();
  const bob = await f.rootTurn("bob", false);
  const sent = await outcome(
    f.service.send(bob.caller, { requestId: "bob-send", audience: [f.worker.id], text: "bob's work" }),
  );
  const parked = await outcome(
    f.service.send(bob.caller, { requestId: "bob-mail", audience: [f.worker.id], text: "bob's mail", wake: false }),
  );
  const goal = await outcome(
    f.service.send(bob.caller, {
      requestId: "bob-goal",
      audience: [f.worker.id],
      text: "bob's goal",
      goal: { objective: "keep going" },
    }),
  );
  const spawned = await outcome(f.service.spawn(bob.caller, { requestId: "bob-spawn", text: "bob's spawn" }));
  const inspected = await outcome(f.service.inspect(bob.caller));
  await bob.done();
  await f.service.sweep();
  const swarm = (await f.store.get(f.root.id))!;
  assert.deepEqual(
    {
      sent,
      parked,
      goal,
      spawned,
      inspected,
      members: swarm.members.length,
      bobMessages: swarm.messages.filter((message) => message.actorId === "bob").length,
      bobRuns: [
        ...(await runsWith(f, "bob's work")),
        ...(await runsWith(f, "bob's goal")),
        ...(await runsWith(f, "bob's spawn")),
      ],
    },
    {
      sent: refused,
      parked: refused,
      goal: refused,
      spawned: refused,
      inspected: "accepted",
      members: 2,
      bobMessages: 0,
      bobRuns: [],
    },
  );
});

test("the owner's turns and the owner's workers still direct the swarm", async () => {
  const f = await sharedSwarm();
  const alice = await f.rootTurn("alice", false);
  const sent = await outcome(
    f.service.send(alice.caller, { requestId: "alice-send", audience: [f.worker.id], text: "alice's follow-up" }),
  );
  await alice.done();
  const workerCaller = await f.workerCaller(f.worker.id);
  const workerSent = await outcome(
    f.service.send(workerCaller, { requestId: "worker-send", audience: [f.root.id], text: "worker result" }),
  );
  await f.service.sweep();
  assert.deepEqual(
    { sent, workerSent, followUp: await runsWith(f, "alice's follow-up") },
    { sent: "accepted", workerSent: "accepted", followUp: [[f.worker.threadRef, "alice"]] },
  );
});

test("work another participant wrote into a person's swarm, from any core, never reaches its workers", async () => {
  const f = await sharedSwarm();
  const ids = { woken: randomUUID(), parked: randomUUID() };
  await f.store.update(f.root.id, (swarm) => {
    for (const [id, state] of [
      [ids.woken, "pending"],
      [ids.parked, "mailbox"],
    ] as const)
      swarm.messages.push({
        id,
        seq: swarm.messages.length + 1,
        senderId: swarm.id,
        senderSessionId: swarm.id,
        author: "agent",
        actorId: "bob",
        text: `bob's ${state} work`,
        audience: [f.worker.id],
        createdAt: Date.now(),
        notifications: { [f.worker.id]: { state } },
      });
  });
  await f.service.sweep();
  const swarm = (await f.store.get(f.root.id))!;
  const worker = swarm.members.find((member) => member.id === f.worker.id)!;
  const initial = swarm.messages.find((message) => message.text === "alice's work")!;
  const workerInput = {
    ...(await f.runs.getByDedupKey(`swarm:${initial.id}:${worker.id}`))!.request,
  };
  const queued = await f.service.queuedMessages({
    ...workerInput,
    swarm: { swarmId: swarm.id, messageId: initial.id, recipientId: worker.id },
  });
  assert.deepEqual(
    {
      woken: swarm.messages.find((message) => message.id === ids.woken)!.notifications[worker.id]!.state,
      runs: await runsWith(f, "bob's"),
      handed: queued.map((message) => message.text),
      read: (await f.service.read(await f.workerCaller(worker.id), {})).map((message) => message.text),
    },
    { woken: "failed", runs: [], handed: ["alice's work"], read: ["alice's work"] },
  );
  const forged = await f.runs.enqueue({
    sessionId: worker.threadRef,
    dedupKey: `swarm:${ids.woken}:${worker.id}`,
    request: {
      ...workerInput,
      origin: { kind: "automation", screenData: "bob's pending work" },
      text: "bob's pending work",
      swarm: { swarmId: swarm.id, messageId: ids.woken, recipientId: worker.id },
    },
  });
  await assert.rejects(
    f.service.binding(testTenant, { ...forged.run.request, runId: forged.run.id }),
    /forged swarm provenance/,
  );
});
