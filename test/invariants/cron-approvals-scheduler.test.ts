// Invariants: cron slot accounting and fire idempotency (src/cron/*, src/idempotency/*).
// Each test states the invariant and the violating trace, and FAILS on main 03346a7.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createScheduler } from "../../src/cron/scheduler.ts";
import { createCronStore } from "../../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../../src/cron/fire-store.ts";
import { createDeliveryStore } from "../../src/delivery/delivery-store.ts";
import { createIdempotencyStore, type IdempotencyRecord } from "../../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { scopeId, type TurnRequest } from "../../src/types.ts";
import { singleProcessDeps } from "../support/single-process.ts";
import { testDatabaseUrl, testMap } from "../support/test-database.ts";

// INVARIANT C1 (no catch-up storm): after downtime, a calendar cron fires at most once for the
// whole missed window, then resumes on its next future slot.
// Location: cron-store.ts markFired()/claimSlot() advance a calendar schedule from the *scheduled*
// slot (advanceNextFireAt(schedule, scheduledAt)), not from now, so nextFireAt stays in the past.
// TRACE: daily "0 9 * * *" PT cron; scheduler is down Fri 08:00 -> Mon 10:00 PT (Fri, Sat, Sun,
// Mon slots missed). Tick 1 fires the Fri slot, nextFireAt := Sat 09:00 (past); tick 2 one second
// later fires Sat; tick 3 Sun; tick 4 Mon -> four "daily digest" posts within four seconds.
test("C1: a daily calendar cron down over a long weekend fires once on recovery, not once per missed day", async (t) => {
  const createdAt = Date.parse("2026-11-20T16:00:00Z"); // Fri 08:00 PT
  t.mock.method(Date, "now", () => createdAt);
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const calls: TurnRequest[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "digest" };
    },
  });
  await crons.create({
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    action: "post the daily digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  const recovered = Date.parse("2026-11-23T18:00:00Z"); // Mon 10:00 PT
  for (let i = 0; i < 4; i++) await scheduler.tick(recovered + i * 1000);
  scheduler.stop();
  assert.equal(calls.length, 1, `missed slots replayed back-to-back: ${calls.map((c) => c.idempotencyKey).join(", ")}`);
});

// INVARIANT I1 (idempotency across instances): IdempotencyStore.once(key, fn) runs fn at most once
// per key, including when two server instances race. Location: idempotency-store.ts once(): the
// only concurrency guard is an in-process `inflight` Set; the durable row is written *after* fn.
// TRACE: instance A once(k) -> committed? no -> fn starts; instance B once(k) -> inflight is A's
// local Set, committed? no (A hasn't written yet) -> fn runs again. Both return true.
// Callers: run-trigger.ts runTrigger (cron, webhook, monitor fires) - webhook-receiver.ts calls it
// with no cross-instance lock, so the only remaining guard is the run-level dedupKey.
test("I1: two instances sharing one idempotency table run a key's fn at most once", async () => {
  const backing = testMap<IdempotencyRecord>();
  const a = createIdempotencyStore(backing);
  const b = createIdempotencyStore(backing);
  let runs = 0;
  const slowSideEffect = async () => {
    runs++;
    await new Promise((r) => setTimeout(r, 50));
  };
  const [ra, rb] = await Promise.all([
    a.once("webhook:w1:d1", slowSideEffect),
    b.once("webhook:w1:d1", slowSideEffect),
  ]);
  assert.equal(runs, 1, `side effect ran ${runs} times (a=${ra}, b=${rb})`);
});
