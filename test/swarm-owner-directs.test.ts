import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { swarmFixture } from "./support/swarm-fixture.ts";
import { readFileSync } from "node:fs";
import { ownerUrl } from "./support/test-tenant.ts";
import { testMigratedDatabaseUrl } from "./support/test-database.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createSwarmStore } from "../src/swarms/swarm-store.ts";
import { withoutTenant } from "../src/tenants/context.ts";
import { errMessage } from "../src/util/errors.ts";

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "accepted",
    (error: unknown) => errMessage(error),
  );
const refused = "only the person who started this swarm can send or spawn work; its workers run as them";

async function sharedSwarm(options: Parameters<typeof swarmFixture>[0] = {}) {
  const f = await swarmFixture({ channel: "C1", ...options });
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

test("migration withdraws work another participant left in a person's swarm before this check", async () => {
  const url = testMigratedDatabaseUrl();
  const runs = createPostgresRunStore(url).runs;
  const sessions = createPostgresSessionStore(url);
  const f = await sharedSwarm({
    runs,
    sessions,
    store: createSwarmStore(createPostgresMapFactory(url).map("swarms", ["pending"]), { runs, sessions }),
  });
  const worker = (await f.store.get(f.root.id))!.members.find((member) => member.id === f.worker.id)!;
  const initial = (await f.store.get(f.root.id))!.messages[0]!;
  const workerInput = (await f.runs.getByDedupKey(`swarm:${initial.id}:${worker.id}`))!.request;
  const ids = { woken: randomUUID(), parked: randomUUID(), queued: randomUUID() };
  const queued = await f.runs.enqueue({
    sessionId: worker.threadRef,
    dedupKey: `swarm:${ids.queued}:${worker.id}`,
    request: {
      ...workerInput,
      text: "bob's queued work",
      swarm: { swarmId: f.root.id, messageId: ids.queued, recipientId: worker.id },
    },
  });
  await f.store.update(f.root.id, (swarm) => {
    for (const [id, notification] of [
      [ids.woken, { state: "pending" }],
      [ids.parked, { state: "mailbox" }],
      [ids.queued, { state: "queued", runId: queued.run.id }],
    ] as const)
      swarm.messages.push({
        id,
        seq: swarm.messages.length + 1,
        senderId: swarm.id,
        senderSessionId: swarm.id,
        author: "agent",
        actorId: "bob",
        text: `bob's ${notification.state} work`,
        audience: [worker.id],
        createdAt: Date.now(),
        notifications: { [worker.id]: notification },
      });
  });
  const owner = createPgPool(ownerUrl(url).toString());
  await withoutTenant(() => owner.q(readFileSync("db/migrations/0030-withdraw-non-owner-swarm-work.sql", "utf8")));
  await owner.close();
  await f.service.sweep();
  const swarm = (await f.store.get(f.root.id))!;
  const queuedForWorker = await f.service.queuedMessages({
    ...workerInput,
    swarm: { swarmId: swarm.id, messageId: initial.id, recipientId: worker.id },
  });
  const read = await f.service.read(await f.workerCaller(worker.id), {});
  assert.deepEqual(
    {
      states: swarm.messages
        .filter((message) => message.actorId === "bob")
        .map((m) => m.notifications[worker.id]!.state),
      runs: (await f.runs.list())
        .filter((run) => run.request.text.includes("bob's"))
        .map((run) => [run.id, run.status]),
      handed: queuedForWorker.map((message) => message.text),
      read: read.filter((message) => message.text.includes("bob's")).length,
    },
    {
      states: ["failed", "failed", "failed"],
      runs: [[queued.run.id, "failed"]],
      handed: ["alice's work"],
      read: 0,
    },
  );
});
