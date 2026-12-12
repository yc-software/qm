import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryVectorIndexer } from "../src/memory/vector-indexer.ts";
import { createNoopLeaderLease } from "../src/persistence/leader-lease.ts";
import type { MemoryVectorStore, MemoryVector } from "../src/memory/postgres-vector-store.ts";
import type { MemoryEmbedder } from "../src/model/embeddings.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";
import { currentTenant } from "../src/tenants/context.ts";
import { personalScope } from "../src/types.ts";

function fixture() {
  let now = 1000;
  const requests: Array<{ model: string; limit: number; dimensions?: number; afterId?: string }> = [];
  const writes: MemoryVector[][] = [];
  const failures: unknown[] = [];
  const prunes: string[] = [];
  const store: Pick<MemoryVectorStore, "missing" | "put" | "prune" | "claimTenants"> = {
    claimTenants: async () => [{ tenantId: TEST_TENANT, id: "memory" }],
    async missing(model, limit, dimensions, _signal, afterId) {
      requests.push({ model, limit, dimensions, afterId });
      return [
        {
          scope: personalScope("a"),
          factId: String(Number(afterId ?? 0) + 64),
          hash: "hash",
          text: afterId ? "good" : "bad",
        },
      ];
    },
    put: async (rows) => void writes.push([...rows]),
    prune: async (model, limit) => (assert.equal(limit, 200), prunes.push(model), 0),
  };
  const embedder: MemoryEmbedder = { id: "model", embed: async (texts) => texts.map(() => [1, 0]) };
  const indexer = createMemoryVectorIndexer({
    claim: store.claimTenants,
    resolve: async () => ({ store, embedder }),
    leaderLease: createNoopLeaderLease(),
    now: () => now,
    onError: (error) => void failures.push(error),
  });
  return { store, embedder, indexer, requests, writes, failures, prunes, advance: (ms = 600001) => void (now += ms) };
}

test("indexer advances the bounded cursor before a failed batch so later facts can progress", async () => {
  const f = fixture();
  const baseMissing = f.store.missing;
  let mode: "normal" | "empty" | "readError" | "splitFail" | "full" = "normal";
  let failNext = false;
  let failBad = true;
  const page = (fact: Awaited<ReturnType<typeof baseMissing>>[0]) =>
    Array.from({ length: 64 }, (_, i) => ({ ...fact!, factId: String(i + 1), text: "good" }));
  f.store.missing = async (...args) => {
    if (mode === "readError") throw new Error("db read");
    const [fact] = await baseMissing(...args);
    if (mode === "empty") return [];
    if (mode === "full") return (f.advance(20_000), page(fact!));
    if (mode === "splitFail") {
      if (args[4] === "192") return [];
      return args[4] === undefined ? page(fact!) : [{ ...fact!, text: "bad" }];
    }
    return [fact!];
  };
  f.embedder.embed = async (texts) => {
    if (failNext || (failBad && texts.includes("bad"))) throw ((failNext = false), new Error("poison batch"));
    return texts.map(() => [1, 0]);
  };
  const run = async (n: number, ms = 0, next: typeof mode = "normal") => {
    mode = next;
    if (ms) f.advance(ms);
    for (let i = 0; i < n; i++) await f.indexer.tick();
    mode = "normal";
  };
  const ids = (from = 0) => f.requests.slice(from).map((r) => r.afterId);
  await run(1);
  await run(1, 20_000, "empty");
  await run(1, 20_000);
  failNext = true;
  await run(1, 15_000);
  assert.deepEqual([ids(), f.failures.length, f.writes[0]?.[0]?.factId], [[undefined, "64", "64", "128"], 2, "128"]);
  await run(1, 65_000);
  assert.deepEqual([ids(-2), f.writes.at(-1)![0]!.factId, f.failures.length], [["192", undefined], "256", 3]);
  await run(1, 59_000, "empty");
  await run(2, 60_000);
  assert.equal(f.failures.length, 3);
  await run(1, 121_000, "splitFail");
  assert.deepEqual([f.failures.length, f.writes.at(-1)!.length], [4, 64]);
  await run(2, 239_000);
  assert.equal(f.requests.at(-1)!.afterId, "192");
  failBad = false;
  await run(1, 241_000, "empty");
  for (const next of ["full", "empty", "full", "readError"] as const) await run(1, 0, next);
  await run(2);
  assert.deepEqual(ids(-6), [undefined, undefined, "64", undefined, "64", undefined]);
  failBad = true;
  await run(1);
  f.embedder.id = "model-2";
  failBad = false;
  await run(2);
  failBad = true;
  await run(1);
  f.embedder.embed = async (texts) => texts.map(() => [1, 0, 0]);
  await run(3);
  assert.deepEqual(ids(-5), [undefined, undefined, "64", undefined, undefined]);
});

test("indexer allows only one batch in flight even if a sweep overlaps", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  f.embedder.embed = async (texts) => {
    if (texts[0] === "bad") {
      started.resolve();
      await gate.promise;
    }
    return texts.map(() => [1, 0]);
  };
  const first = f.indexer.tick();
  await started.promise;
  const second = f.indexer.tick();
  assert.equal(first, second);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.writes.length, 1);
});

test("indexer resets its cursor on model and same-model dimension changes, and wraps at the end", async () => {
  const f = fixture();
  const missing = f.store.missing;
  const put = f.store.put;
  let empty = false;
  f.store.missing = async (...args) => {
    const [fact] = await missing(...args);
    return empty
      ? []
      : Array.from({ length: 64 }, (_, i) => ({ ...fact!, factId: String(Number(args[4] ?? 0) + i + 1) }));
  };
  f.store.put = async (...args) => (await put(...args), f.advance(20_000));
  await f.indexer.tick();
  f.advance();
  f.embedder.embed = async (texts) => texts.map(() => [1, 0, 0]);
  await f.indexer.tick();
  f.embedder.id = "new-model";
  await f.indexer.tick();
  assert.ok(f.requests.every((request) => request.afterId === undefined));
  assert.deepEqual(
    f.requests.map((request) => request.dimensions),
    [2, 3, 3],
  );
  empty = true;
  await f.indexer.tick();
  assert.equal(f.requests.at(-1)!.afterId, "64");
  empty = false;
  await f.indexer.tick();
  assert.equal(f.requests.at(-1)!.afterId, undefined);
});

test("indexer reindexes earlier edits during a continuous trickle without extra idle scans", async () => {
  const f = fixture();
  const facts = new Map([[1, { hash: "h1", text: "original" }]]);
  const vectors = new Map<number, string>();
  f.store.missing = async (model, limit, dimensions, _signal, afterId) => {
    f.requests.push({ model, limit, dimensions, afterId });
    return [...facts]
      .filter(([id, row]) => id > Number(afterId ?? 0) && vectors.get(id) !== row.hash)
      .sort(([a], [b]) => a - b)
      .slice(0, limit)
      .map(([id, row]) => ({ scope: personalScope("a"), factId: String(id), hash: row.hash, text: row.text }));
  };
  f.store.put = async (rows) => (f.writes.push([...rows]), rows.forEach((r) => vectors.set(Number(r.factId), r.hash)));
  await f.indexer.tick();
  facts.set(1, { hash: "h1-v2", text: "edited" }).set(2, { hash: "h2", text: "new-2" });
  await f.indexer.tick();
  facts.set(3, { hash: "h3", text: "new-3" });
  await f.indexer.tick();
  await f.indexer.tick();
  const written = f.writes.map((b) => b.map((r) => r.factId));
  assert.deepEqual(
    [vectors.get(1), vectors.get(2), vectors.get(3), f.requests.length, f.prunes.length, written],
    ["h1-v2", "h2", "h3", 4, 4, [["1"], ["1", "2"], ["3"]]],
  );
});

test("indexer refuses malformed batches and never writes after losing its leader lease", async () => {
  const f = fixture();
  f.embedder.embed = async (texts) => (texts[0] === "bad" ? [[1, 0, 0]] : [[1, 0]]);
  await f.indexer.tick();
  assert.equal(f.writes.length, 0);
  assert.equal(f.failures.length, 1);
  const lost = Promise.withResolvers<void>();
  f.embedder.embed = async (texts) => {
    if (texts[0] === "bad") lost.resolve();
    return texts.map(() => [1, 0]);
  };
  const indexer = createMemoryVectorIndexer({
    claim: f.store.claimTenants,
    resolve: async () => ({ store: f.store, embedder: f.embedder }),
    leaderLease: { hold: async (_key, fn) => fn(lost.promise) },
    onError: (error) => void f.failures.push(error),
  });
  await indexer.tick();
  assert.equal(f.writes.length, 0);
  assert.equal(f.failures.length, 2);
});

test("fact embeddings stay bounded and dimension probes are cached for ten minutes", async () => {
  const f = fixture();
  const calls: string[][] = [];
  f.store.missing = async () => [
    { scope: personalScope("a"), factId: "1", hash: "full-text-hash", text: "x".repeat(12000) },
  ];
  f.embedder.embed = async (texts) => (calls.push(texts), texts.map(() => [1, 0]));
  await f.indexer.tick();
  await f.indexer.tick();
  assert.equal(calls.filter((texts) => texts[0] === "Memory index dimension probe.").length, 1);
  assert.equal(calls.filter((texts) => texts[0]?.length === 8000).length, 2);
  assert.equal(f.writes[0]![0]!.hash, "full-text-hash");
  f.advance();
  await f.indexer.tick();
  assert.equal(calls.filter((texts) => texts[0] === "Memory index dimension probe.").length, 2);
});

for (const operation of ["embed", "put"] as const) {
  test(`indexer reports both ${operation} and prune failures without masking either`, async () => {
    const f = fixture();
    const primary = new Error(`${operation} failed`);
    const cleanup = new Error("prune failed");
    if (operation === "embed")
      f.embedder.embed = async (texts) => {
        if (texts[0] === "bad") throw primary;
        return texts.map(() => [1, 0]);
      };
    else
      f.store.put = async () => {
        throw primary;
      };
    f.store.prune = async () => {
      throw cleanup;
    };
    await f.indexer.tick();
    assert.equal(f.failures.length, 2);
    assert.ok(f.failures.some((e) => e === primary || (e instanceof Error && e.cause === primary)));
    assert.ok(f.failures.includes(cleanup));
  });
}

test("indexer drains full batches within twenty seconds and prunes once per tick", async () => {
  const f = fixture();
  const missing = f.store.missing;
  const put = f.store.put;
  const sizes = [64, 64, 3, 0];
  f.store.missing = async (...args) => {
    const [fact] = await missing(...args);
    return Array.from({ length: sizes.shift() ?? 0 }, (_, i) => ({
      ...fact!,
      factId: String(Number(args[4] ?? 0) + i + 1),
    }));
  };
  f.store.put = async (...args) => (await put(...args), f.advance(10_000));
  await f.indexer.tick();
  assert.deepEqual(
    f.writes.map((rows) => rows.length),
    [64, 64],
  );
  assert.equal(f.prunes.length, 1);
  await f.indexer.tick();
  assert.deepEqual(
    f.writes.map((rows) => rows.length),
    [64, 64, 3],
  );
  await f.indexer.tick();
  assert.deepEqual(
    f.requests.map((request) => request.afterId),
    [undefined, "64", "128", undefined],
  );
  assert.equal(f.prunes.length, 3);
  assert.deepEqual(f.failures, []);
});

test("stopping a mid-drain indexer aborts promptly without another put", { timeout: 1000 }, async () => {
  const f = fixture();
  const missing = f.store.missing;
  const entered = Promise.withResolvers<void>();
  f.store.missing = async (...args) => {
    const [fact] = await missing(...args);
    return Array.from({ length: 64 }, (_, i) => ({ ...fact!, factId: String(Number(args[4] ?? 0) + i + 1) }));
  };
  f.embedder.embed = async (texts, signal) => {
    if (f.writes.length) {
      entered.resolve();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
    }
    return texts.map(() => [1, 0]);
  };
  const tick = f.indexer.tick();
  await entered.promise;
  await f.indexer.stop();
  await tick;
  assert.equal(f.writes.length, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.prunes.length, 0);
});

test("one tenant's failing embedder does not stop later tenants from indexing", async () => {
  const f = fixture();
  const broken = "00000000-0000-4000-8000-0000000000b2";
  const indexer = createMemoryVectorIndexer({
    claim: async () => [
      { tenantId: broken, id: "memory" },
      { tenantId: TEST_TENANT, id: "memory" },
    ],
    resolve: async () => ({
      store: f.store,
      embedder:
        currentTenant() === broken
          ? { id: "model", embed: async () => Promise.reject(new Error("bad key")) }
          : f.embedder,
    }),
    leaderLease: createNoopLeaderLease(),
    now: () => 1000,
    onError: (error) => void f.failures.push(error),
  });
  await indexer.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.failures.length, 1);
  assert.equal((f.failures[0] as Error).message, `tenant ${broken}`);
  await indexer.tick();
  assert.equal(f.writes.length, 2);
  assert.equal(f.failures.length, 2);
});
