import { it, test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DEFAULTS, defaultHeartbeatIntervalMs } from "../src/config.ts";
import { createIdempotencyStore, type IdempotencyRecord } from "../src/idempotency/idempotency-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import { testMap } from "./support/test-database.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

test("once runs fn the first time and skips on replay", async () => {
  const store = createIdempotencyStore(testMap());
  let runs = 0;
  assert.equal(await store.once("k", async () => void runs++), true);
  assert.equal(await store.once("k", async () => void runs++), false);
  assert.equal(runs, 1);
  assert.equal(await store.committed("k"), true);
});

test("a failed fn stays retryable (not committed)", async () => {
  const store = createIdempotencyStore(testMap());
  await assert.rejects(
    store.once("k", async () => {
      throw new Error("boom");
    }),
  );
  assert.equal(await store.committed("k"), false);
  let ran = false;
  assert.equal(await store.once("k", async () => void (ran = true)), true);
  assert.equal(ran, true);
});

test("durable backing: a committed key survives a restart (new store over the same map)", async () => {
  const backing = testMap<IdempotencyRecord>();
  const before = createIdempotencyStore(backing);
  let runs = 0;
  await before.once("webhook:w1:d1", async () => void runs++);
  assert.equal(runs, 1);

  const after = createIdempotencyStore(backing);
  assert.equal(await after.committed("webhook:w1:d1"), true);
  assert.equal(await after.once("webhook:w1:d1", async () => void runs++), false);
  assert.equal(runs, 1);
});

test("lookups are point reads — committed() never scans the whole table into RAM", async () => {
  const inner = testMap<IdempotencyRecord>();
  let allCalls = 0;
  const backing = {
    ...inner,
    all: async () => {
      allCalls++;
      return inner.all();
    },
  };
  await inner.put("k1", { key: "k1", at: Date.now() });
  const store = createIdempotencyStore(backing);
  assert.equal(await store.committed("k1"), true);
  assert.equal(await store.committed("nope"), false);
  let ran = 0;
  await store.once("k2", async () => void ran++);
  assert.equal(ran, 1);
  assert.equal(allCalls, 0, "no full-table seed on boot or lookup");
});

test("retention: records older than retentionMs are pruned from memory and the backing", async () => {
  const backing = testMap<IdempotencyRecord>();
  let t = 0;
  const store = createIdempotencyStore(backing, { retentionMs: 100, pruneIntervalMs: 1, now: () => t });
  t = 10;
  await store.once("old", async () => {});
  t = 500;
  await store.once("fresh", async () => {});
  for (let i = 0; i < 50 && (await backing.get("old")) != null; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(await backing.get("old"), null, "the stale record is swept from the backing");
  assert.ok(await backing.get("fresh"), "records inside the retention window are kept");
  assert.equal(await store.committed("old"), false);
  assert.equal(await store.committed("fresh"), true);
});

test("retention: an expired record stops deduping even before the sweep runs", async () => {
  const backing = testMap<IdempotencyRecord>();
  let t = 0;
  const store = createIdempotencyStore(backing, { retentionMs: 100, pruneIntervalMs: 10_000, now: () => t });
  t = 10;
  await store.once("k", async () => {});
  t = 50;
  assert.equal(await store.committed("k"), true);
  t = 200;
  assert.equal(await store.committed("k"), false, "lookups honor the cutoff, not the sweep schedule");
  let ran = 0;
  assert.equal(await store.once("k", async () => void ran++), true, "an expired key is replayable again");
  assert.equal(ran, 1);
});

test("multi-instance: concurrent once() runs fn once, committed() stays false in-flight, and claims renew or reclaim", async (t) => {
  const backing = testMap<IdempotencyRecord>();
  let now = 1_000;
  const opts = { now: () => now, retentionMs: 500_000 };
  const [podA, podB] = [createIdempotencyStore(backing, opts), createIdempotencyStore(backing, opts)];
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let runs = 0;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const first = podA.once("evt-1", async () => {
    runs++;
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const inFlightRow = (await backing.get("evt-1"))!;
  const initialExpiry = inFlightRow.claimExpiresAt!;
  assert.deepEqual(
    [inFlightRow.at, await podB.committed("evt-1"), await podB.once("evt-1", async () => void runs++)],
    [undefined, false, false],
  );
  const beatMs = defaultHeartbeatIntervalMs(CONFIG_DEFAULTS.leaseTtlMs);
  now += beatMs;
  t.mock.timers.tick(beatMs);
  for (let i = 0; i < 40 && ((await backing.get("evt-1"))?.claimExpiresAt ?? 0) <= initialExpiry; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(((await backing.get("evt-1"))?.claimExpiresAt ?? 0) > initialExpiry);
  now = initialExpiry + 1;
  assert.equal(await podB.once("evt-1", async () => void runs++), false);
  release.resolve();
  assert.deepEqual(
    [await first, runs, await podB.committed("evt-1"), (await backing.get("evt-1"))?.claimToken],
    [true, 1, true, undefined],
  );
  const p = () => Promise.withResolvers<void>();
  const [sIn, sOut, tIn, tOut] = [p(), p(), p(), p()];
  const stale = podA.once("stale-1", async () => (sIn.resolve(), await sOut.promise));
  await sIn.promise;
  now += CONFIG_DEFAULTS.leaseTtlMs + 1;
  const successor = podB.once("stale-1", async () => (tIn.resolve(), await tOut.promise));
  await tIn.promise;
  const successorToken = (await backing.get("stale-1"))!.claimToken;
  sOut.resolve();
  assert.deepEqual([await stale, (await backing.get("stale-1"))?.claimToken], [false, successorToken]);
  tOut.resolve();
  assert.deepEqual([await successor, await podB.committed("stale-1")], [true, true]);
  const [s2In, s2Out] = [p(), p()];
  const stale2 = podA.once("stale-2", async () => (s2In.resolve(), await s2Out.promise));
  await s2In.promise;
  now += CONFIG_DEFAULTS.leaseTtlMs + 1;
  assert.equal(await podB.once("stale-2", async () => {}), true);
  s2Out.resolve();
  assert.equal(await stale2, false);
  const broken = createIdempotencyStore({ ...backing, deleteIf: () => Promise.reject(new Error("db down")) }, opts);
  await assert.rejects(
    broken.once("err-1", () => Promise.reject(new Error("work failed"))),
    /work failed/,
  );
  assert.deepEqual([await podB.committed("err-1"), await podB.once("err-1", async () => {})], [false, false]);
  now += CONFIG_DEFAULTS.leaseTtlMs;
  let reclaimed = 0;
  const results = await Promise.all([
    podA.once("err-1", async () => void reclaimed++),
    podB.once("err-1", async () => void reclaimed++),
  ]);
  assert.deepEqual([results.sort(), reclaimed], [[false, true], 1]);
});

describeTwoTenants("multi-tenant isolation on one shared IdempotencyStore", (db) => {
  it("isolates inflight and committed state between tenants sharing identical keys", async () => {
    const store = createIdempotencyStore(db.maps.map<IdempotencyRecord>("idempotency"));
    const [a, b] = db.tenants;
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let runsB = 0;
    const inflightA = withTenant(a, () =>
      store.once("shared-key", async () => {
        entered.resolve();
        await release.promise;
      }),
    );
    await entered.promise;
    assert.equal(await withTenant(b, () => store.committed("shared-key")), false);
    assert.equal(await withTenant(b, () => store.once("shared-key", async () => void runsB++)), true);
    assert.deepEqual([runsB, await withTenant(a, () => store.committed("shared-key"))], [1, false]);
    release.resolve();
    assert.deepEqual([await inflightA, await withTenant(a, () => store.committed("shared-key"))], [true, true]);
  });
});
