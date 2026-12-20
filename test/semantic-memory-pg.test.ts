import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresVectorStore, type MemoryVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createSemanticMemoryService } from "../src/memory/semantic-recall.ts";
import { createMemoryVectorIndexer } from "../src/memory/vector-indexer.ts";
import { factHash, type MemoryFact } from "../src/memory/facts.ts";
import { personalScope } from "../src/types.ts";

const url = process.env.DATABASE_URL;
const ids = (facts: readonly MemoryFact[]) => facts.map((fact) => fact.id);
const write = (
  store: MemoryVectorStore,
  scope: string,
  facts: readonly MemoryFact[],
  model = "test-v1",
  vector: (fact: MemoryFact) => number[] = () => [1, 0],
) =>
  store.put(facts.map((fact) => ({ scope, model, factId: fact.id, hash: factHash(fact.text), vector: vector(fact) })));

function pgFixture(t: TestContext, prefix: string) {
  const index = createPostgresVectorStore(url!);
  t.after(() => index.close());
  return { scope: `personal:${prefix}-${randomUUID()}`, base: createPostgresMemoryService(url!), index };
}

async function pgClient(t: TestContext) {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  t.after(() => client.end());
  return client;
}

test(
  "Postgres native cosine persists across instances and treats edited/deleted facts as unindexed/gone",
  { skip: !url },
  async (t) => {
    const { scope, base, index } = pgFixture(t, "semantic");
    await base.capture(scope, ["original browser preference"], Date.now());
    const facts = await base.facts!(scope);
    await write(index, scope, facts);
    const search = () => index.search({ scope, model: "test-v1", vector: [1, 0], ids: ids(facts), limit: 10 });
    assert.equal((await search())[0]!.factId, facts[0]!.id);
    const secondIndex = createPostgresVectorStore(url!);
    t.after(() => secondIndex.close());
    const calls: string[][] = [];
    const memory = createSemanticMemoryService(
      base,
      async () => ({ id: "test-v1", embed: async (texts) => (calls.push(texts), texts.map(() => [1, 0])) }),
      secondIndex,
    );
    assert.match((await memory.recall(scope, { query: "verify" }))[0]!.text, /original/);
    assert.deepEqual(calls, [["verify"]]);
    await base.edit!(scope, [{ id: facts[0]!.id, text: "revised browser preference" }]);
    const stale = await search();
    assert.deepEqual(
      stale.map((row) => row.factId),
      [facts[0]!.id],
    );
    assert.notEqual(stale[0]!.updatedAt, facts[0]!.updatedAt);
    assert.ok(Math.abs(stale[0]!.score - 0.2) < 1e-9);
    assert.match((await memory.recall(scope, { query: "verify" }))[0]!.text, /revised/);
    const revised = await base.facts!(scope);
    const unindexed = await index.search({
      scope,
      model: "test-v1",
      vector: [1, 0],
      ids: ids(revised),
      limit: 10,
      minSimilarity: 0.9,
    });
    assert.deepEqual(
      unindexed.map((row) => row.factId),
      [revised[0]!.id],
    );
    assert.ok(Math.abs(unindexed[0]!.score - 0.2) < 1e-9);
    await write(index, scope, revised);
    assert.equal(
      (await index.search({ scope, model: "test-v1", vector: [1, 0], ids: ids(revised), limit: 10 }))[0]!.score,
      1,
    );
    await base.delete!(scope, [facts[0]!.id]);
    assert.deepEqual(await search(), []);
    assert.deepEqual(await index.search({ scope, model: "test-v1", vector: [1, 0], ids: ids(revised), limit: 10 }), []);
    assert.deepEqual(await memory.recall(scope, { query: "verify" }), []);
    assert.ok(!(await index.missing("test-v1", 256)).some((row) => row.factId === facts[0]!.id));
  },
);

test("native cosine returns one stable ranking and excludes other scopes/models", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "ranking");
  await base.capture(scope, ["first", "second"], 1000);
  const facts = await base.facts!(scope);
  await write(index, scope, facts, "rank-model", () => [3, 4]);
  await write(index, scope, facts, "other-model", () => [1, 0]);
  await write(index, personalScope("other"), facts, "rank-model", () => [1, 0]);
  const ranked = await index.search({ scope, model: "rank-model", vector: [2, 0], ids: ids(facts), limit: 10 });
  assert.ok(ranked.every((row) => Math.abs(row.score - 0.6) < 1e-6));
  assert.deepEqual(
    await index.search({ scope, model: "rank-model", vector: [2, 0], ids: ids(facts), limit: 10, minSimilarity: 0.9 }),
    [],
  );
  assert.deepEqual(
    ranked.map((row) => row.factId),
    facts.map((fact) => fact.id).sort((a, b) => Number(BigInt(a) - BigInt(b))),
  );
});

test("model and dimension drift fall back until reindexed", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "width");
  await base.capture(scope, ["real embedding width"], 1000);
  const facts = await base.facts!(scope);
  const wide = [1, 0, 0];
  await write(index, scope, facts, "wide-model", () => wide);
  const unindexedScore = async (model: string, vector: number[]) => {
    const rows = await index.search({ scope, model, vector, ids: ids(facts), limit: 10 });
    return rows.length === 1 && Math.abs(rows[0]!.score - 0.2) < 1e-9;
  };
  assert.ok(await unindexedScore("wide-model", [1, 0]));
  assert.ok(await unindexedScore("new-model", wide));
  assert.ok(
    (await index.missing("wide-model", 256, 2, undefined, String(BigInt(facts[0]!.id) - 1n))).some(
      (row) => row.factId === facts[0]!.id,
    ),
  );
  assert.ok(
    !(await index.missing("wide-model", 256, 2, undefined, facts[0]!.id)).some((row) => row.factId === facts[0]!.id) &&
      !(await index.missing("wide-model", 256, 2, undefined, undefined, String(BigInt(facts[0]!.id) - 1n))).some(
        (row) => row.factId === facts[0]!.id,
      ),
  );
  await write(index, scope, facts, "wide-model", () => [1, 0]);
  assert.equal(
    (await index.search({ scope, model: "wide-model", vector: [1, 0], ids: ids(facts), limit: 10 }))[0]!.score,
    1,
  );
  await assert.rejects(
    index.put([{ scope, model: "wide-model", factId: facts[0]!.id, hash: factHash(facts[0]!.text), vector: [0, 0] }]),
    /Invalid memory embedding/,
  );
});

const storedVectors = async (client: pg.Client, scope: string, model: string) =>
  (
    await client.query(
      `SELECT fact_id, fact_hash, dimensions, embedding::text AS embedding FROM memory_fact_vectors
       WHERE scope_id = $1 AND model = $2 ORDER BY fact_id`,
      [scope, model],
    )
  ).rows as { fact_id: string; fact_hash: string; dimensions: number; embedding: string }[];

test("put waits on in-flight edits and never writes stale or deleted fact vectors", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "race");
  const model = `race-${randomUUID()}`;
  const client = await pgClient(t);
  await base.capture(scope, ["race alpha", "race beta"], 1000);
  const [alpha, beta] = await base.facts!(scope);
  await client.query("BEGIN");
  await client.query("UPDATE memory_facts SET text = 'race alpha edited' WHERE id = $1", [alpha!.id]);
  let settled = false;
  const pending = write(index, scope, [alpha!, beta!], model).finally(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(settled, false);
  await client.query("COMMIT");
  await pending;
  assert.deepEqual(
    (await storedVectors(client, scope, model)).map((row) => row.fact_id),
    [beta!.id],
  );
  const edited = (await base.facts!(scope)).find((fact) => fact.id === alpha!.id)!;
  await write(index, scope, [edited], model, () => [0, 1]);
  await write(index, scope, [alpha!], model, () => [1, 0]);
  const fresh = (await storedVectors(client, scope, model)).find((row) => row.fact_id === alpha!.id)!;
  assert.equal(fresh.fact_hash, factHash("race alpha edited"));
  assert.equal(fresh.embedding, "[0,1]");
  await base.delete!(scope, [beta!.id]);
  await write(index, scope, [beta!], model, () => [0, 1]);
  assert.equal((await storedVectors(client, scope, model)).find((row) => row.fact_id === beta!.id)!.embedding, "[1,0]");
  while (await index.prune(model, 256, 2));
  assert.deepEqual(
    (await storedVectors(client, scope, model)).map((row) => row.fact_id),
    [alpha!.id],
  );
});

test("prune deletes stale model, hash, deleted, and dimension rows in bounded batches", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "prune");
  const model = `prune-${randomUUID()}`;
  const client = await pgClient(t);
  await base.capture(scope, ["prune keep", "prune edit", "prune delete", "prune wide", "prune unknown width"], 1000);
  const [keep, edit, gone, wide, unknown] = await base.facts!(scope);
  await write(index, scope, [keep!, edit!, gone!, unknown!], model);
  await write(index, scope, [wide!], model, () => [1, 0, 0]);
  await write(index, scope, [keep!], `${model}-old`);
  await base.edit!(scope, [{ id: edit!.id, text: "prune edit revised" }]);
  await base.delete!(scope, [gone!.id]);
  assert.equal(await index.prune(model, 1, 2), 1);
  let removed = 1;
  for (let deleted = -1; deleted; removed += deleted) {
    deleted = await index.prune(model, 2, 2);
    assert.ok(deleted <= 2);
  }
  assert.ok(removed >= 4);
  assert.deepEqual(
    (await storedVectors(client, scope, model)).map((row) => row.fact_id),
    [keep!.id, unknown!.id],
  );
  assert.deepEqual(await storedVectors(client, scope, `${model}-old`), []);
  await write(index, scope, [wide!], model, () => [1, 0, 0]);
  while (await index.prune(model, 256));
  assert.deepEqual(
    (await storedVectors(client, scope, model)).map((row) => row.fact_id),
    [keep!.id, wide!.id, unknown!.id],
  );
});

test(
  "stored fact hashes match factHash and the ranked search covers only the requested facts",
  { skip: !url },
  async (t) => {
    const { scope, base, index } = pgFixture(t, "hash");
    const client = await pgClient(t);
    await base.capture(scope, ["café ☃ naïve", "second", "third", "fourth"], 1000);
    const facts = await base.facts!(scope);
    await base.edit!(scope, [{ id: facts[1]!.id, text: "second — edited ✓" }]);
    const edited = await base.facts!(scope);
    const stored = await client.query("SELECT id, text_hash FROM memory_facts WHERE scope_id = $1 ORDER BY id", [
      scope,
    ]);
    assert.deepEqual(
      stored.rows.map((row) => [String(row.id), row.text_hash]),
      edited.map((fact) => [fact.id, factHash(fact.text)]),
    );
    await write(index, scope, edited, "hash-model", (fact) => (fact.text.startsWith("third") ? [1, 0] : [1, 1]));
    const search = (wanted: readonly MemoryFact[]) =>
      index.search({ scope, model: "hash-model", vector: [1, 0], ids: ids(wanted), limit: 10 });
    const ranked = await search(edited);
    assert.equal(ranked[0]!.factId, edited[2]!.id);
    assert.equal(ranked[0]!.updatedAt, edited[2]!.updatedAt);
    assert.ok(Math.abs(ranked[0]!.score - 1) < 1e-9);
    const subset = await search([edited[0]!, edited[1]!]);
    assert.deepEqual(subset.map((row) => row.factId).sort(), [edited[0]!.id, edited[1]!.id].sort());
    assert.deepEqual(await search([]), []);
    assert.deepEqual(
      (await index.missing("hash-model", 256)).filter((row) => row.scope === scope),
      [],
    );
  },
);

test("search returns the nearest facts within the limit and follows re-embedded vectors", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "sketch");
  await base.capture(
    scope,
    Array.from({ length: 12 }, (_, i) => `sketch fact ${i}`),
    1000,
  );
  const facts = await base.facts!(scope);
  const target = facts.at(-1)!;
  await write(index, scope, facts, "sketch-model", () => [0.5, 1, 1]);
  const search = () => index.search({ scope, model: "sketch-model", vector: [1, 0, 0], ids: ids(facts), limit: 2 });
  const before = await search();
  assert.equal(before.length, 2);
  assert.ok(before.every((row) => Math.abs(row.score - 1 / 3) < 1e-6));
  await write(index, scope, [target], "sketch-model", () => [1, -0.1, -0.1]);
  const after = await search();
  assert.equal(after.length, 2);
  assert.equal(after[0]!.factId, target.id);
  assert.ok(after[0]!.score > 0.98);
  assert.ok(Math.abs(after[1]!.score - 1 / 3) < 1e-6);
});

test("unindexed facts never crowd indexed matches out of the candidate pool", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "unindexed");
  await base.capture(
    scope,
    Array.from({ length: 11 }, (_, i) => `pending fact ${i}`),
    1000,
  );
  await base.capture(scope, ["newest pending fact"], 2000);
  const facts = await base.facts!(scope);
  await write(index, scope, [facts[0]!], "pending-model", () => [1, 0, 0]);
  await write(index, scope, [facts[1]!], "pending-model", () => [0.5, 1, 1]);
  const search = (minSimilarity?: number) =>
    index.search({ scope, model: "pending-model", vector: [1, 0, 0], ids: ids(facts), limit: 2, minSimilarity });
  assert.deepEqual(
    (await search()).map((row) => row.factId),
    [facts[0]!.id, facts[1]!.id],
  );
  const strict = await search(0.9);
  assert.deepEqual(
    strict.map((row) => row.factId),
    [facts[0]!.id, facts[11]!.id],
  );
  assert.ok(Math.abs(strict[1]!.score - 0.2) < 1e-9);
});

test("indexer refreshes earlier edits during trickle and backs off failing batches", { skip: !url }, async (t) => {
  const { scope, base, index } = pgFixture(t, "trickle");
  const model = `trickle-${randomUUID()}`;
  let [now, start, poison, delay, retryDelay, abort30] = [1000, 1000, true, 0, 0, false];
  let timeoutCtl = new AbortController();
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => (timeoutCtl = new AbortController()).signal;
  t.after(() => (AbortSignal.timeout = origTimeout));
  const [errors, failSizes] = [[] as unknown[], [] as number[]];
  const embedder = {
    id: model,
    embed: async (texts: string[], signal?: AbortSignal) => {
      if (texts[0] === "Memory index dimension probe." || texts[0] === "aisle") return [[1, 0]];
      const isPoison = texts.some((x) => x.startsWith("poison "));
      if (poison && isPoison) throw (failSizes.push(texts.length), new Error("poison"));
      const ms = isPoison ? retryDelay : delay;
      if (abort30 && now - start + ms >= 30_000)
        await (timeoutCtl.abort(new DOMException("Timeout", "TimeoutError")), signal?.throwIfAborted());
      return ((now += ms), texts.map((text) => (text.includes("aisle") ? [1, 0] : [0.6, 0.8])));
    },
  };
  const indexer = createMemoryVectorIndexer({
    claim: () => index.claimTenants(),
    resolve: async () => ({ store: index, embedder }),
    leaderLease: { hold: async (_k, fn) => fn(new Promise<void>(() => {})) },
    now: () => now,
    onError: (error) => void errors.push(error),
  });
  const step = async (text?: string, ms = 30_000) => {
    now = start = start + ms;
    if (text) await base.capture(scope, [text], now);
    await indexer.tick();
  };
  const missingIds = async () =>
    (await index.missing(model, 256, 2)).filter((r) => r.scope === scope).map((r) => r.factId);
  const recall = createSemanticMemoryService(base, async () => embedder, index);
  const top = async () => (await recall.recall(scope, { query: "aisle" }))[0]!.text;
  await step("prefers window seats");
  const [first] = await base.facts!(scope);
  const editFirst = (text: string) => base.edit!(scope, [{ id: first!.id, text }]);
  await editFirst("prefers aisle seats");
  for (let i = 1; i <= 5; i++) await step(`distractor ${i}`);
  const find = async (text: string) => (await base.facts!(scope)).find((f) => f.text === text)!;
  const ranked = await index.search({ scope, model, vector: [1, 0], ids: ids(await base.facts!(scope)), limit: 3 });
  assert.ok(
    ranked[0]!.factId === first!.id && Math.abs(ranked[0]!.score - 1) < 1e-9 && /aisle seats/.test(await top()),
  );
  await step("poison fact", 5_000);
  const bad = await find("poison fact");
  for (let i = 0; i <= 11; i++) await step(i ? `good fact ${i}` : undefined);
  assert.deepEqual([await missingIds(), errors.length >= 2 && errors.length <= 3], [[bad.id], true]);
  for (let i = 1; i <= 2; i++) await (await step(), step(`minute ${i}`));
  [poison] = [
    false,
    assert.deepEqual(await missingIds(), [bad.id]),
    await editFirst("prefers quiet bulkhead aisle seats"),
  ];
  await step("continuing arrival", 10 * 60_000);
  assert.deepEqual([await missingIds(), /quiet bulkhead aisle/.test(await top())], [[], true]);
  await (await step("after recovery 1", 5_000),
  await editFirst("prefers front aisle seats"),
  step("after recovery 2", 5_000));
  assert.match(await top(), /front aisle/);
  [delay, retryDelay, poison] = [22_000, 22_000, true];
  await step("poison slow");
  const badSlow = await find("poison slow");
  for (let i = 1; i <= 12; i++) await step(i <= 11 ? `slow good ${i}` : undefined);
  assert.deepEqual([await missingIds(), failSizes.every((n) => n === 1)], [[badSlow.id], true]);
  [poison] = [false, await editFirst("prefers slow aisle seats")];
  await (await step("slow rec 1", 10 * 60_000), await step("slow rec 2"), step("slow rec 3"));
  assert.deepEqual([await missingIds(), /slow aisle/.test(await top())], [[], true]);
  [delay, retryDelay, abort30, poison] = [15_000, 18_000, true, true];
  [poison] = [false, await step("poison abort"), await editFirst("prefers aborted-handoff aisle seats")];
  for (let i = 1; i <= 7; i++) await step(`med rec ${i}`);
  assert.deepEqual([await missingIds(), /aborted-handoff aisle/.test(await top())], [[], true]);
  [delay, retryDelay, abort30, poison] = [0, 0, false, true];
  await (await base.capture(scope, ["poison p1", ...Array.from({ length: 63 }, (_, i) => `pad ${i}`)], now),
  await step(),
  step("fact 65 initial"));
  const f65 = await find("fact 65 initial");
  await base.edit!(scope, [{ id: f65.id, text: "fact 65 edited aisle" }]);
  for (let i = 0; i < 30; i++) await step();
  assert.ok(!(await missingIds()).includes(f65.id) && /fact 65 edited aisle/.test(await top()));
});
