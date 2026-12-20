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
  let lost = Promise.withResolvers<void>();
  const requests: Array<{ model: string; limit: number; dimensions?: number; afterId?: string; upToId?: string }> = [];
  const writes: MemoryVector[][] = [];
  const failures: unknown[] = [];
  const prunes: string[] = [];
  const store: Pick<MemoryVectorStore, "missing" | "put" | "prune" | "claimTenants"> = {
    claimTenants: async () => [{ tenantId: TEST_TENANT, id: "memory" }],
    async missing(model, limit, dimensions, _signal, afterId, upToId) {
      requests.push({ model, limit, dimensions, afterId, upToId });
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
    leaderLease: { hold: async (_k, fn) => ((lost = Promise.withResolvers()), fn(lost.promise)) },
    now: () => now,
    onError: (error) => void failures.push(error),
  });
  const advance = (ms = 600001) => void (now += ms);
  const abort = () => lost.resolve();
  return { store, embedder, indexer, requests, writes, failures, prunes, now: () => now, abort, advance };
}

test("indexer advances the bounded cursor before a failed batch so later facts can progress", async () => {
  const f = fixture();
  const baseMissing = f.store.missing;
  let mode: "normal" | "empty" | "readError" | "splitFail" | "full" = "normal";
  let [failNext, failBad] = [false, true];
  const page = (fact: Awaited<ReturnType<typeof baseMissing>>[0], start = 0) =>
    Array.from({ length: 64 }, (_, i) => ({ ...fact!, factId: String(start + i + 1), text: "good" }));
  f.store.missing = async (...args) => {
    if (mode === "readError") throw new Error("db read");
    const [fact] = await baseMissing(...args);
    if (mode === "empty" || (mode === "splitFail" && args[5] === undefined)) return [];
    if (mode === "full") return (f.advance(20_000), page(fact!));
    if (mode === "splitFail") return args[4] === "64" ? page(fact!, 64) : [{ ...fact!, text: "bad" }];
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
  assert.deepEqual(
    [ids(-2), f.requests.at(-1)!.upToId, f.writes.at(-1)![0]!.factId, f.failures.length],
    [["192", undefined], "256", "256", 3],
  );
  await run(1, 59_000, "empty");
  await run(2, 60_000);
  assert.equal(f.failures.length, 3);
  await run(1, 121_000, "splitFail");
  assert.deepEqual(
    [f.failures.length, f.writes.at(-1)!.length, f.requests.at(-2)!.afterId, f.requests.at(-1)!.upToId],
    [4, 64, "64", "384"],
  );
  await run(2, 239_000);
  assert.equal(f.requests.at(-1)!.afterId, "448");
  failBad = false;
  await run(2, 241_000, "empty");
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

test("indexer reindexes earlier edits during trickle and hands off bounded slow, full-batch, and timed-out retries", async (t) => {
  const f = fixture();
  const facts = new Map([[1, { hash: "h1", text: "original" }]]);
  const [vectors, calls] = [new Map<number, string>(), [] as string[][]];
  let [start, poison, delay, retryDelay, abort30] = [f.now(), false, 0, 0, false];
  let timeoutCtl = new AbortController();
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => (timeoutCtl = new AbortController()).signal;
  t.after(() => (AbortSignal.timeout = origTimeout));
  f.store.missing = async (model, limit, dimensions, _s, afterId, upToId) => (
    f.requests.push({ model, limit, dimensions, afterId, upToId }),
    [...facts]
      .filter(([id, r]) => id > Number(afterId ?? 0) && (!upToId || id <= Number(upToId)) && vectors.get(id) !== r.hash)
      .sort(([a], [b]) => a - b)
      .slice(0, limit)
      .map(([id, r]) => ({ scope: personalScope("a"), factId: String(id), hash: r.hash, text: r.text }))
  );
  f.store.put = async (rows) => (f.writes.push([...rows]), rows.forEach((r) => vectors.set(Number(r.factId), r.hash)));
  f.embedder.embed = async (texts, signal) => {
    if (texts[0] === "Memory index dimension probe.") return [[1, 0]];
    calls.push(texts);
    if (poison && texts.includes("poison")) throw new Error("poison");
    const ms = texts.includes("poison") ? retryDelay : delay;
    if (abort30 && f.now() - start + ms >= 30_000)
      await (timeoutCtl.abort(new DOMException("Timeout", "TimeoutError")), signal?.throwIfAborted());
    return (f.advance(ms), texts.map(() => [1, 0]));
  };
  await (await f.indexer.tick(),
  facts.set(1, { hash: "h1-v2", text: "edited" }).set(2, { hash: "h2", text: "new-2" }),
  f.indexer.tick());
  await (facts.set(3, { hash: "h3", text: "new-3" }), await f.indexer.tick(), f.indexer.tick());
  assert.deepEqual(
    [vectors.get(1), vectors.get(2), vectors.get(3), f.requests.length, f.prunes.length],
    ["h1-v2", "h2", "h3", 4, 4],
  );
  assert.deepEqual(
    f.writes.map((b) => b.map((r) => r.factId)),
    [["1"], ["1", "2"], ["3"]],
  );
  const step = async (id?: number, hash?: string, text?: string) => {
    f.advance(start + 30_000 - f.now());
    if (id !== undefined) facts.set(id, { hash: hash!, text: text! });
    await ((start = f.now()), f.indexer.tick());
  };
  for (const [d, rd, ab, id, hash, tag] of [
    [22_000, 22_000, false, 4, "h1-v3", "slow"],
    [15_000, 18_000, true, 11, "h1-v4", "med"],
  ] as const) {
    [delay, retryDelay, abort30, poison] = [d, rd, ab, true];
    await step(id, `p${id}`, "poison");
    [poison] = [false, facts.set(1, { hash, text: tag })];
    for (let i = id + 1; i <= id + 6; i++) await step(i, `h${i}`, `${tag} ${i}`);
    assert.deepEqual([vectors.get(1), vectors.get(id), vectors.get(id + 6)], [hash, `p${id}`, `h${id + 6}`]);
  }
  assert.ok(calls.some((t) => t.includes("poison") && !t.some((s) => s.startsWith("slow "))));
  [abort30, delay, retryDelay, poison] = [true, 0, 35_000, false];
  await step(18, "p3", "poison");
  const hangs = calls.length;
  await step();
  assert.equal(calls.length, hangs);
  [abort30, delay, retryDelay, poison] = [false, 0, 0, true];
  for (let i = 19; i <= 81; i++) facts.set(i, { hash: `h${i}`, text: `p ${i}` });
  await step(82, "h82", "page2");
  for (let i = 19; i <= 81; i++) vectors.delete(i);
  facts.set(82, { hash: "h82-v2", text: "page2-edited" });
  for (let k = 0; k < 25; k++) await step();
  assert.equal(vectors.get(82), "h82-v2");
});

test("indexer refuses malformed batches and never writes after losing its leader lease", async () => {
  const f = fixture();
  f.embedder.embed = async (texts) => (texts[0] === "bad" ? [[1, 0, 0]] : [[1, 0]]);
  await f.indexer.tick();
  assert.deepEqual([f.writes.length, f.failures.length], [0, 1]);
  f.embedder.embed = async (texts) => (texts[0] === "bad" && f.abort(), texts.map(() => [1, 0]));
  await f.indexer.tick();
  assert.deepEqual([f.writes.length, f.failures.length], [0, 2]);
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
    const [primary, cleanup] = [new Error(`${operation} failed`), new Error("prune failed")];
    if (operation === "embed")
      f.embedder.embed = async (texts) => (texts[0] === "bad" ? Promise.reject(primary) : texts.map(() => [1, 0]));
    else f.store.put = async () => Promise.reject(primary);
    f.store.prune = async () => Promise.reject(cleanup);
    await f.indexer.tick();
    assert.ok(
      f.failures.length === 2 &&
        f.failures.includes(cleanup) &&
        f.failures.some((e) => e === primary || (e instanceof Error && e.cause === primary)),
    );
  });
}

test("indexer drains full batches within twenty seconds and prunes once per tick", async () => {
  const f = fixture();
  const [missing, put, sizes] = [f.store.missing, f.store.put, [64, 64, 3, 0]];
  f.store.missing = async (...args) => {
    const [fact] = await missing(...args);
    return Array.from({ length: sizes.shift() ?? 0 }, (_, i) => ({
      ...fact!,
      factId: String(Number(args[4] ?? 0) + i + 1),
    }));
  };
  f.store.put = async (...args) => (await put(...args), f.advance(10_000));
  await f.indexer.tick();
  assert.deepEqual([f.writes.map((r) => r.length), f.prunes.length], [[64, 64], 1]);
  await f.indexer.tick();
  assert.deepEqual(
    f.writes.map((r) => r.length),
    [64, 64, 3],
  );
  await f.indexer.tick();
  assert.deepEqual(
    [f.requests.map((r) => r.afterId), f.prunes.length, f.failures],
    [[undefined, "64", "128", undefined], 3, []],
  );
});

test("stopping a mid-drain indexer aborts promptly without another put", { timeout: 1000 }, async () => {
  const f = fixture();
  const [missing, entered] = [f.store.missing, Promise.withResolvers<void>()];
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
  await (await entered.promise, await f.indexer.stop(), tick);
  assert.deepEqual([f.writes.length, f.requests.length, f.prunes.length], [1, 2, 0]);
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
  assert.deepEqual([f.writes.length, f.failures.length, (f.failures[0] as Error).message], [1, 1, `tenant ${broken}`]);
  await indexer.tick();
  assert.deepEqual([f.writes.length, f.failures.length], [2, 2]);
});
