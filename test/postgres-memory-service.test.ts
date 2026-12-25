import { testTenant } from "./support/test-tenant.ts";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { readApprovalPolicy } from "../src/auto-pilot/approval-policy.ts";
import { disclosedMemory } from "../src/memory/disclosure.ts";
import { createRegistryMemoryService } from "../src/memory/registry-memory.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { emptyMemoryRegistry } from "./support/memory-registry.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { MemoryFactsMissing } from "../src/memory/facts.ts";
import { scopeId } from "../src/types.ts";
import { recallAcrossScopes, searchAcrossScopes } from "../src/memory/cross-scope.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres memory tests";
const at = Date.UTC(2026, 4, 31);

async function sql(text: string, params: unknown[] = []) {
  const pool = new pg.Pool({ connectionString: URL });
  try {
    return (await pool.query(text, params)).rows;
  } finally {
    await pool.end();
  }
}

beforeEach(async () => {
  if (!URL) return;
  await sql("DELETE FROM memory_facts");
});

test(
  "a scoped notebook hint selects matching facts with their provenance, without limiting the number of matches",
  { skip },
  async () => {
    const memory = createPostgresMemoryService(URL!);
    const scope = scopeId("personal", "U1");
    await memory.capture(
      scope,
      ["Unrelated", ...Array.from({ length: 25 }, (_, n) => `  ExAmPlE [a_b] ${n}`), "example [aXb]", "Example [*]"],
      at,
    );
    const hits = await memory.facts!(scope, { tenant: testTenant, containsAny: ["example [a_b]", "example [*]"] });
    assert.equal(hits.length, 26);
    assert.deepEqual(
      hits,
      (await memory.facts!(scope)).filter((f) => f.text.includes("[a_b]") || f.text.includes("[*]")),
    );
  },
);

test("approval snapshots read both disclosed notebooks at the cost of one fresh read", { skip }, async (t) => {
  const db = createPostgresMemoryService(URL!);
  const actor = { id: "U1", type: "internal" as const };
  const scopeId = "personal:U1";
  const org = "org:test";
  const read = [scopeId, org];
  const memory = disclosedMemory(
    createRegistryMemoryService({
      registry: emptyMemoryRegistry,
      defaultMemory: createRoutedMemoryService({ providers: { db }, routes: [{ provider: "db", scopes: read }] }),
    }),
    { actor, targetScope: scopeId, nativeScopes: read, audience: [actor], open: false },
  );
  const snapshot = (scopes = read, view = memory) =>
    readApprovalPolicy(
      testTenant,
      "demo/app",
      { actorId: actor.id, scopeId, exp: 1 },
      view,
      { captureSoulSnapshot: async () => null },
      { read: scopes },
    );
  const rule = "Auto-pilot approval [*] hold";
  await db.capture(org, [rule], at);
  await db.capture(scopeId, [rule + " hidden"], at);
  await sql("UPDATE memory_facts SET sources = ARRAY['personal:other'] WHERE scope_id = $1 AND tenant_id = $2", [
    scopeId,
    testTenant.id,
  ]);
  const queries = t.mock.method(pg.Client.prototype, "query");
  assert.deepEqual((await snapshot([org])).policy, [rule]);
  const one = queries.mock.callCount();
  assert.ok(one > 0);
  queries.mock.resetCalls();
  assert.deepEqual((await snapshot()).holds, []);
  assert.equal(queries.mock.callCount(), one);
  await db.capture(scopeId, [rule + " new"], at);
  const next = await snapshot();
  assert.deepEqual(next.policy, [rule]);
  assert.deepEqual(next.holds, [rule + " new"]);
  const reversed = await snapshot([org, scopeId]);
  assert.deepEqual(reversed.policy, next.policy);
  assert.deepEqual(reversed.holds, next.holds);
  const wrong = new Map([
    [org, { content: rule }],
    ["personal:other", { content: "" }],
  ]);
  await assert.rejects(snapshot(read, { ...memory, readNotebooks: async () => wrong }), /authorized scopes/);
});

test("pg memory: add, edit and delete by id; a bad id rolls back the whole call", { skip }, async () => {
  const memory = createPostgresMemoryService(URL!);
  const sid = scopeId("personal", "U1");
  assert.equal(
    await memory.capture(sid, ["Prefers terse replies", "Owns billing"], at, {
      actorId: "U1",
      context: "conversation",
    }),
    2,
  );
  assert.equal(await memory.capture(sid, ["prefers terse replies"], at, { actorId: "U1", context: "conversation" }), 0);
  const [terse, billing] = await memory.facts!(sid);

  await assert.rejects(
    memory.edit!(sid, [
      { id: terse!.id, text: "Prefers short replies" },
      { id: "999999", text: "x" },
    ]),
    (e: unknown) => e instanceof MemoryFactsMissing && e.ids.join() === "999999",
  );
  await assert.rejects(memory.delete!(scopeId("personal", "U2"), [billing!.id]), MemoryFactsMissing);
  assert.equal(await memory.read(sid), "- (2026-05-31) Prefers terse replies\n- (2026-05-31) Owns billing");

  await memory.edit!(sid, [{ id: `#${terse!.id}`, text: "- (2020-01-01) Prefers short replies" }]);
  await memory.delete!(sid, [billing!.id]);
  const second = createPostgresMemoryService(URL!);
  assert.deepEqual(
    (await second.query(sid, "short", 5)).map(({ text }) => text),
    [`#${terse!.id} (2026-05-31) Prefers short replies`],
  );
  assert.equal(await second.read(sid), "- (2026-05-31) Prefers short replies");
  const [row] = await sql("SELECT deleted_at FROM memory_facts WHERE id = $1", [billing!.id]);
  assert.ok(row?.deleted_at, "delete keeps the row, marked deleted");
});

test("pg memory: the capturing session is stored and that session never gets the fact back", { skip }, async () => {
  const memory = createPostgresMemoryService(URL!);
  const sid = scopeId("personal", "U1");
  await memory.capture(
    sid,
    ["Owns billing"],
    at,
    { actorId: "U1", context: "self" },
    { mode: "automatic", sessionId: "S" },
  );
  await memory.capture(sid, ["Prefers terse replies"], at, { actorId: "U1", context: "self" });
  const [billing, terse] = await memory.facts!(sid);
  assert.equal(billing!.sessionId, "S");
  assert.equal(terse!.sessionId, undefined);
  const recalled = async (sessionId: string) =>
    (await recallAcrossScopes(memory, [sid], { sessionId })).map((fact) => fact.text);
  assert.deepEqual(await recalled("S"), ["- (2026-05-31) Prefers terse replies"]);
  assert.deepEqual(await recalled("T"), ["- (2026-05-31) Prefers terse replies", "- (2026-05-31) Owns billing"]);
  assert.deepEqual(await searchAcrossScopes(memory, [sid], "billing", 20, { sessionId: "S" }), []);
  assert.equal((await searchAcrossScopes(memory, [sid], "billing", 20, { sessionId: "T" })).length, 1);
});
