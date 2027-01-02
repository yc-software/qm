import { channelPair, storeChannels, storeMembers, testMember } from "./support/directory-fixtures.ts";
import { testTenant } from "./support/test-tenant.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryTidyService, withMemoryTidy, type MemoryTidyProfile } from "../src/memory/tidy.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import type { MemoryFact } from "../src/memory/facts.ts";
import { scopeId, type ScopeId, type TurnRequest } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";

function fixture(extra: Partial<Parameters<typeof createScheduler>[0]> = {}) {
  const notebooks = new Map<ScopeId, MemoryFact[]>();
  const timezones = new Map<string, string>();
  const store = testMap<MemoryTidyProfile>();
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const calls: TurnRequest[] = [];
  const fact = (updatedAt: number): MemoryFact => ({
    id: String(updatedAt),
    text: "Prefers concise replies",
    sensitivity: "ordinary",
    sources: [],
    sourceUnknown: false,
    createdAt: updatedAt,
    updatedAt,
  });
  const deps = {
    store,
    memory: { facts: async (scope: ScopeId) => notebooks.get(scope) ?? [] },
    timezone: async (id: string) => timezones.get(id),
    crons,
    scheduler: { notifyChanged: () => {} },
  };
  const service = createMemoryTidyService(deps);
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createMemoryDeliveryStore(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    idempotency: createIdempotencyStore(testMap()),
    skipFire: (cron) => service.skipFire(cron),
    notebookOnlyMemory: (cron) => service.manages(cron),
    run: async (request) => {
      calls.push(request);
      return { status: "silent" };
    },
    ...extra,
  });
  const cronOf = async (scope: ScopeId) => (await crons.get((await store.get(scope))!.cronId!))!;
  const fireAt = async (scope: ScopeId, at: number) => {
    const cron = await cronOf(scope);
    await crons.update(cron.id, { schedule: { everyMs: 60_000 } });
    await scheduler.tick(at);
    await crons.update(cron.id, { schedule: cron.schedule });
  };
  return { deps, notebooks, timezones, store, crons, calls, service, scheduler, cronOf, fact, fireAt };
}

const alice = scopeId("personal", "alice");

test("the first fact in a notebook creates its nightly tidy cron near 3 AM", async () => {
  const f = fixture();
  const channel = scopeId("channel", "C1");
  f.timezones.set("alice", "Europe/London");
  for (const scope of [alice, scopeId("personal", "bob"), channel, scopeId("team", "T1")]) {
    await f.service.ensure(scope);
    await f.service.ensure(scope);
  }
  await createMemoryTidyService(f.deps).ensure(channel);

  assert.equal((await f.crons.list()).length, 3);
  const personal = await f.cronOf(alice);
  assert.match(personal.schedule.cron!, /^\d+ 3 \* \* \*$/);
  assert.equal(personal.schedule.timezone, "Europe/London");
  assert.equal(personal.owner, "alice");
  assert.equal((await f.cronOf(scopeId("personal", "bob"))).schedule.timezone, "America/Los_Angeles");
  const shared = await f.cronOf(channel);
  assert.equal(shared.ownerScopeId, channel);
  assert.equal(shared.owner, "system:channel:C1");
});

test("a claim interrupted before its cron was switched on is finished on the next capture", async () => {
  const f = fixture();
  const cron = await f.crons.create({
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: alice,
    schedule: { cron: "7 3 * * *", timezone: "UTC" },
    action: "tidy",
    enabled: false,
  });
  await f.store.put(alice, { cronId: cron.id, arming: true });
  await f.service.ensure(alice);
  assert.equal((await f.crons.get(cron.id))?.enabled, true);
  assert.deepEqual(await f.store.get(alice), { cronId: cron.id });
  assert.equal((await f.crons.list()).length, 1);

  await f.crons.setEnabled(cron.id, false);
  await f.service.ensure(alice);
  assert.equal((await f.crons.get(cron.id))?.enabled, false, "a cron someone switched off stays off");
});

test("captures that add facts ensure the notebook's tidy cron, including through disclosed views", async () => {
  const ensured: ScopeId[] = [];
  let added = 1;
  const base = { capture: async () => added, withDisclosure: () => base } as unknown as MemoryService;
  const memory = withMemoryTidy(base, async (scope) => {
    ensured.push(scope);
  });
  await memory.capture(alice, ["fact"], 0);
  added = 0;
  await memory.capture(scopeId("personal", "bob"), ["duplicate"], 0);
  added = 2;
  await memory.withDisclosure!({} as never).capture(scopeId("channel", "C1"), ["fact"], 0);
  assert.deepEqual(ensured, [alice, scopeId("channel", "C1")]);
});

test("a scheduled fire runs the tidy only when the notebook changed since the last tidy", async () => {
  const f = fixture();
  f.notebooks.set(alice, [f.fact(1)]);
  await f.service.ensure(alice);
  const id = (await f.cronOf(alice)).id;

  await f.fireAt(alice, Date.now() + 120_000);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0]!.text, /memory notebook/);
  assert.equal(f.calls[0]!.surface, "cron");

  await f.fireAt(alice, Date.now() + 240_000);
  assert.equal(f.calls.length, 1);
  const { runs } = await f.crons.listFires(id);
  assert.equal(runs.at(-1)!.status, "silent");
  assert.equal(runs.at(-1)!.sessionId, undefined);

  f.notebooks.set(alice, [f.fact(1), f.fact(Date.now() + 300_000)]);
  await f.fireAt(alice, Date.now() + 360_000);
  assert.equal(f.calls.length, 2);
});

test("only the claimed tidy job's turns see the notebook alone, whatever its title or task says", async () => {
  const f = fixture();
  f.notebooks.set(alice, [f.fact(Date.now())]);
  await f.service.ensure(alice);
  const tidy = await f.cronOf(alice);
  const copy = await f.crons.create({
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: alice,
    title: tidy.title!,
    schedule: { ...tidy.schedule, cron: "0 4 * * *" },
    action: tidy.action!,
  });

  await f.fireAt(alice, Date.now() + 120_000);
  await f.crons.update(tidy.id, { action: "Summarize my week." });
  for (const id of [tidy.id, copy.id]) {
    const fired = await f.scheduler.runNow(id);
    assert.ok(fired.started);
    await fired.settled;
  }

  assert.deepEqual(
    f.calls.map((call) => call.memoryNotebookOnly === true),
    [true, true, false],
  );
});

test("a failed tidy does not count, and run-now always runs", async () => {
  const f = fixture();
  f.notebooks.set(alice, [f.fact(1)]);
  await f.service.ensure(alice);
  const id = (await f.cronOf(alice)).id;
  await f.crons.recordFire(id, { fireKey: "k1", threadRef: "t1", firedAt: 5, endedAt: 6, status: "failed" });
  assert.equal(await f.service.skipFire(await f.cronOf(alice)), undefined);

  await f.crons.recordFire(id, { fireKey: "k2", threadRef: "t2", firedAt: 7, endedAt: 8, status: "ok" });
  assert.ok(await f.service.skipFire(await f.cronOf(alice)));
  const result = await f.scheduler.runNow(id);
  assert.ok(result.started);
  await result.settled;
  assert.equal(f.calls.length, 1);
});

test("never overrides the owner's edits or recreates a deleted tidy cron", async () => {
  const f = fixture();
  await f.service.ensure(alice);
  const id = (await f.cronOf(alice)).id;
  const schedule = { cron: "0 5 * * *", timezone: "America/New_York" };
  await f.crons.update(id, { schedule });
  await createMemoryTidyService(f.deps).ensure(alice);
  assert.deepEqual((await f.crons.get(id))!.schedule, schedule);
  await f.crons.delete(id);
  await createMemoryTidyService(f.deps).ensure(alice);
  assert.equal((await f.crons.list()).length, 0);
});

test("room-owned tidy skips external or invalidated rooms without counting as tidied, then runs once internal", async () => {
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  const ch = { channelId: "C-ext", name: "shared", isPrivate: true };
  await storeMembers(directory, [testMember("alice", "Alice")]);
  await storeChannels(directory, [{ ...ch, isExternal: true }], [], 1, []);
  const f = fixture({ directory });
  const room = scopeId("channel", "C-ext");
  f.notebooks.set(room, [f.fact(10)]);
  await f.service.ensure(room);
  const cron = await f.cronOf(room);
  await f.fireAt(room, Date.now() + 120_000);
  assert.deepEqual(
    [f.calls.length, (await f.crons.get(cron.id))?.enabled, (await f.crons.listFires(cron.id)).runs.at(-1)?.status],
    [0, true, "refused"],
  );
  assert.equal(await f.service.skipFire(await f.cronOf(room)), undefined);
  await storeChannels(directory, [ch], [channelPair("C-ext", "alice")], 2, ["C-ext"]);
  await f.fireAt(room, Date.now() + 240_000);
  assert.equal(f.calls.length, 1);
  const gc = scopeId("group", "partner-chat:1:group:9");
  await directory.upsertGroup(testTenant, "partner-chat:1:group:9", ["bob@example.com"], "partner-chat", 1);
  f.notebooks.set(gc, [f.fact(10)]);
  await f.service.ensure(gc);
  await f.fireAt(gc, Date.now() + 360_000);
  assert.equal(f.calls.length, 2);
});
