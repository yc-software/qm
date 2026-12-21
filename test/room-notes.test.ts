import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createSemanticMemoryService, memoryRecallQuery, RECALL_LIMIT } from "../src/memory/semantic-recall.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { createRegistryMemoryService } from "../src/memory/registry-memory.ts";
import { disclosedMemory } from "../src/memory/disclosure.ts";
import { hashId } from "../src/util/crypto.ts";
import { readMemoryNotebook, type MemoryService, type RoomNotesInput } from "../src/memory/memory-service.ts";
import { storedItem, type NewItem } from "../src/sessions/items.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { emptyMemoryRegistry } from "./support/memory-registry.ts";
import { testTenant } from "./support/test-tenant.ts";

const URL = process.env.DATABASE_URL;
const AT = Date.UTC(2026, 9, 1, 12, 0, 0);
const idsOf = (rows: readonly { matched: boolean; fact: { id: string } }[], m: boolean) =>
  rows.filter((r) => r.matched === m).map((r) => r.fact.id);
const byId = (ids: string[]) => [...ids].sort((a, b) => Number(BigInt(a) - BigInt(b)));
const notes = (svc: MemoryService, over: Partial<RoomNotesInput>, ctx?: { query?: string }) =>
  svc.roomNotes!({ tenant: testTenant, scopes: [], allowed: [], query: "", priorIds: [], limit: 10, ...over }, ctx);

async function countSql<T>(fn: () => Promise<T>): Promise<{ value: T; count: number }> {
  let count = 0;
  const orig = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const raw = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text ?? "");
    const s = raw.trim();
    if (s && !["BEGIN", "COMMIT", "ROLLBACK"].includes(s) && !s.startsWith("SELECT set_config(")) count++;
    return (orig as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof orig;
  try {
    return { value: await fn(), count };
  } finally {
    pg.Client.prototype.query = orig;
  }
}

test("memoryRecallQuery, default routes, static overlay, and structured vs opaque reads", async () => {
  assert.equal(RECALL_LIMIT, 100);
  const item = (seq: number, raw: NewItem) => storedItem(raw, { sessionId: "s", seq, createdAt: AT });
  const hist = [item(1, { kind: "UserMessage", text: "alpha" }), item(2, { kind: "AgentMessage", text: "beta" })];
  assert.equal(memoryRecallQuery("yard lead", hist), "user: alpha\nassistant: beta\nCurrent message: yard lead");
  assert.equal(memoryRecallQuery("yard lead", hist, false), "alpha\nbeta\nyard lead");
  const calls: string[] = [];
  const baseFact = { id: "1", sensitivity: "ordinary" as const, sourceUnknown: false, createdAt: AT, updatedAt: AT };
  const stub = (n: string, structured = true): MemoryService => ({
    recall: async (s) => (calls.push(`${n}:recall:${s}`), []),
    capture: async () => 0,
    query: async () => [],
    read: async (s) => (calls.push(`${n}:read:${s}`), `${n} opaque ${s}`),
    ...(structured && {
      facts: async (s) => (calls.push(`${n}:facts:${s}`), [{ ...baseFact, text: s, sources: [s] }]),
      roomNotes: async (i) => (calls.push(`${n}:roomNotes:${i.readScope ?? "q"}:${i.scopes.join(",")}`), []),
    }),
  });
  let regReads = 0;
  const registry = { ...emptyMemoryRegistry, current: async () => (regReads++, emptyMemoryRegistry.current()) };
  const routes = [
    { provider: "default", scopes: ["personal", "channel:C1"] },
    { provider: "default", scopes: ["channel:C2"], recall: false },
    { provider: "default", scopes: ["channel:C3"], manage: false },
    { provider: "ext", scopes: ["channel:C4", "org"], manage: true },
    { provider: "default", scopes: ["channel:C4"], manage: true },
    { provider: "ext", scopes: ["channel"], manage: false },
  ];
  const extCfg = {
    id: "ext",
    type: "mcp" as const,
    url: "https://brain.example/mcp",
    timeoutMs: 1000,
    attestActor: false,
    read: { tool: "recall", auth: { clientId: "c", clientSecret: "s" }, scopeArg: "scope" },
  };
  const all = ["channel:C1", "channel:C2", "channel:C3", "channel:C4", "channel:C5"];
  const want = ["d:roomNotes:q:channel:C1,channel:C3,channel:C4", "d:roomNotes:channel:C1:channel:C1"];
  const routed = createRoutedMemoryService({ providers: { default: stub("d"), ext: stub("e", false) }, routes });
  const regOf = (defaultMemory: MemoryService, overlay?: { providers: (typeof extCfg)[]; routes: typeof routes }) =>
    createRegistryMemoryService({ defaultMemory, registry, ...(overlay ? { overlay } : {}) });
  for (const [svc, qs, rs, exp] of [
    [routed, all, all, want],
    [regOf(stub("d"), { providers: [extCfg], routes }), all, all, want],
    [regOf(stub("d")), ["channel:C1"], [], ["d:roomNotes:q:channel:C1"]],
  ] as const) {
    calls.length = 0;
    await notes(svc, { scopes: qs, allowed: all, query: "x" });
    for (const s of rs) await notes(svc, { scopes: [s], allowed: all, readScope: s });
    assert.deepEqual([regReads, calls], [0, [...exp]]);
  }
  calls.length = 0;
  const alice = personalScope("alice");
  const actor = { id: "alice", type: "internal" as const };
  const access = { actor, targetScope: alice, nativeScopes: [alice, "org:acme"], audience: [actor], open: false };
  const discRouted = disclosedMemory(routed, access);
  const opaqueReg = regOf(stub("o", false));
  assert.equal(opaqueReg.facts, undefined);
  for (const [svc, scope, exp] of [
    [discRouted, alice, 1],
    [discRouted, "org:acme", "e opaque org:acme"],
    [disclosedMemory(routed, { ...access, nativeScopes: [alice] }), "org:acme", ""],
    [discRouted, "channel:C5", ""],
    [opaqueReg, alice, `o opaque ${alice}`],
  ] as const) {
    const r = await readMemoryNotebook(svc, scope);
    assert.equal("facts" in r ? r.facts.length : r.content, exp);
  }
  assert.deepEqual([regReads, calls], [1, [`d:facts:${alice}`, "e:read:org:acme", `o:read:${alice}`]]);
});

test("pg + semantic roomNotes: FTS, disclosure, priorIds, readScope, tenant, retry", { skip: !URL }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const [base, index] = [createPostgresMemoryService(URL!), createPostgresVectorStore(URL!)];
  const client = new pg.Client({ connectionString: URL! });
  await client.connect();
  t.after(async () => (await client.end(), await index.close()));
  const ch = (k: string) => scopeId("channel", `${k}-${tag}`);
  const [pub, priv, out, noHome] = [ch("pub"), ch("priv"), ch("out"), ch("noHome")];
  const ins = `INSERT INTO memory_facts(scope_id, text, sensitivity, sources, source_unknown, session_id, created_at, updated_at, deleted_at, tenant_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,COALESCE($9::uuid, qm_bound_tenant())) RETURNING id`;
  const seed = async (a: unknown[], tid: string | null = null) =>
    String((await client.query(ins, [...a, tid])).rows[0]!.id);
  const rows: Array<[string, unknown[], boolean]> = [
    ["best", [pub, `Dana promoted Sam to yard lead (${tag})`, "ordinary", [pub], false, null, AT + 10, null], true],
    ["partial", [priv, `Dana likes espresso (${tag})`, "ordinary", [priv], false, null, AT + 20, null], true],
    ["emptyUnkOk", [pub, `yard empty unk (${tag})`, "unknown", [], true, null, AT, null], true],
    ["ordSrcOk", [noHome, `yard ord src (${tag})`, "ordinary", [pub], false, null, AT, null], true],
    ["emptyKnownNo", [pub, `yard empty known (${tag})`, "ordinary", [], false, null, AT, null], false],
    ["emptyHomeNo", [noHome, `yard empty home (${tag})`, "ordinary", [], true, null, AT, null], false],
    ["unkSensHomeNo", [noHome, `yard unk sens (${tag})`, "unknown", [pub], false, null, AT, null], false],
    ["leakedNo", [pub, `yard secret (${tag})`, "ordinary", [pub, out], false, null, AT, null], false],
    ["deletedNo", [pub, `yard deleted (${tag})`, "ordinary", [pub], false, null, AT, AT + 1], false],
    ["sameSessNo", [pub, `yard same sess (${tag})`, "ordinary", [pub], false, "S1", AT + 30, null], false],
    ["priorOld", [pub, `unrelated (${tag})`, "ordinary", [pub], false, null, AT, null], false],
  ];
  const ids: Record<string, string> = {};
  for (const [k, a] of rows) ids[k] = await seed(a);
  await base.facts!(pub);
  const scopes = [pub, priv, noHome];
  const allowed = [pub, priv];
  const priorIds = [ids.priorOld!, ids.best!, ids.deletedNo!, ids.leakedNo!, ids.sameSessNo!, "brain:x", "#9"];
  const q = "what did Dana say the new yard lead O'Reilly\\path is?";
  const res = await countSql(() => notes(base, { scopes, allowed, query: q, priorIds, sessionId: "S1" }));
  const matched = idsOf(res.value, true);
  assert.deepEqual([res.count, matched[0]], [1, ids.best]);
  for (const [k, , ok] of rows) assert.equal(matched.includes(ids[k]!), ok, k);
  assert.deepEqual(idsOf(res.value, false), byId([ids.sameSessNo!, ids.priorOld!]));
  const pubRead = byId([ids.best!, ids.emptyUnkOk!, ids.sameSessNo!, ids.priorOld!]);
  const qCases: Array<[Partial<RoomNotesInput>, boolean, string[]]> = [
    [{ scopes, allowed, query: "the and of", priorIds: [ids.priorOld!] }, false, [ids.priorOld!]],
    [{ scopes: [pub, priv], allowed, query: "unrelated", limit: 2, sessionId: "S1", readScope: pub }, true, pubRead],
    [{ scopes: [pub], allowed, limit: 0, readScope: pub }, true, pubRead],
    [{ scopes: [pub], allowed, readScope: priv }, true, []],
  ];
  for (const [over, m, exp] of qCases) assert.deepEqual(idsOf(await notes(base, over), m), exp);
  const otherId = randomUUID();
  await client.query("INSERT INTO tenants(id) VALUES ($1)", [otherId]);
  await seed([pub, `other tenant yard lead (${tag})`, "ordinary", [pub], false, null, AT, null], otherId);
  const qPub = { scopes: [pub], allowed: [pub], query: "yard lead" };
  assert.ok((await notes(base, qPub)).every((r) => !r.fact.text.includes("other tenant")));
  assert.equal((await withTenant(otherId, (tok) => notes(base, { ...qPub, tenant: tok }))).length, 1);
  const hundred = Array.from({ length: 100 }, (_, i) => ch(`r${i}`));
  for (const r of hundred) await seed([r, `distractor ${r}`, "ordinary", [r], false, null, AT, null]);
  await seed([hundred[99]!, `zirconium crane (${tag})`, "ordinary", [hundred[99]!], false, null, AT, null]);
  const bulk = await countSql(() => notes(base, { scopes: hundred, allowed: hundred, query: "zirconium crane" }));
  assert.deepEqual([bulk.count, bulk.value.map((r) => r.scope)], [1, [hundred[99]]]);
  const [me, rA, rB, rC] = [personalScope(`u-${tag}`), ch("sA"), ch("sB"), ch("sC")];
  await base.capture(me, ["own browser preference"], AT);
  await base.capture(rA, ["older semantic match", "room distractor"], AT);
  await base.capture(rB, ["editable semantic fact", "fresh unindexed crane note"], AT + 10);
  await base.capture(rC, ["room C distractor"], AT);
  const [myF, aF, bF] = await Promise.all([base.facts!(me), base.facts!(rA), base.facts!(rB)]);
  const model = `rm-${tag}`;
  await index.put([
    { scope: me, model, factId: myF[0]!.id, hash: hashId([myF[0]!.text], 64), vector: [1, 0] },
    { scope: rA, model, factId: aF[0]!.id, hash: hashId([aF[0]!.text], 64), vector: [1, 0] },
    { scope: rA, model, factId: aF[1]!.id, hash: hashId([aF[1]!.text], 64), vector: [0, 1] },
    { scope: rB, model, factId: bF[0]!.id, hash: hashId([bF[0]!.text], 64), vector: [1, 0] },
  ]);
  await base.edit!(rB, [{ id: bF[0]!.id, text: "edited unrelated wording" }]);
  let resolves = 0;
  const embedded: string[][] = [];
  const embedder = { id: model, embed: async (ts: string[]) => (embedded.push(ts), ts.map(() => [1, 0])) };
  const sem = createSemanticMemoryService(base, async () => (++resolves, embedder), index);
  const ctx = { query: "user: hi\nCurrent message: verify crane" };
  const both = { scopes: [rA, rB], allowed: [rA, rB] };
  const [personal, room] = await Promise.all([
    sem.recall(me, ctx),
    notes(sem, { ...both, query: "verify crane", priorIds: [aF[1]!.id] }, ctx),
  ]);
  assert.deepEqual([personal.length, resolves, embedded], [1, 1, [["user: hi\nCurrent message: verify crane"]]]);
  assert.deepEqual([idsOf(room, true), idsOf(room, false)], [[aF[0]!.id, bF[1]!.id], [aF[1]!.id]]);
  const semSeq = await countSql(() => notes(sem, { ...both, query: "verify crane" }, ctx));
  const rRead = { scopes: [rA], allowed: [rA], query: "x", limit: 1, readScope: rA };
  const semRead = await countSql(() => notes(sem, rRead));
  assert.deepEqual([semSeq.count, semRead.count, semRead.value.length, resolves], [1, 1, 2, 1]);
  await base.capture(rA, ["very old crane fact"], AT - 1000);
  await base.capture(rA, ["newest distractor in A"], AT + 500);
  await base.capture(rB, ["newest crane update in B"], AT + 500);
  const failQ = { scopes: [rA, rB, rC], allowed: [rA, rB, rC], query: "crane", priorIds: [aF[1]!.id], limit: 2 };
  const mkEmb = (embed: () => Promise<number[][]>) => async () => ({ id: model, embed });
  const badIdx = { ...index, searchRoomNotes: async () => (await client.query("SELECT 1 / 0"), []) };
  const wantFail = ["newest crane update in B", "fresh unindexed crane note"];
  const fails = [
    [mkEmb(() => Promise.reject(new Error("embed timeout"))), index, 1, /embed timeout/],
    [mkEmb(async () => [[1, 0]]), badIdx, 2, /division by zero/],
  ] as const;
  for (const [emb, idx, sqlCount, re] of fails) {
    const errs: unknown[] = [];
    const svc = createSemanticMemoryService(base, emb, idx, { onError: (e) => errs.push(e) });
    const run = await countSql(() => notes(svc, failQ));
    const texts = run.value.filter((r) => r.matched).map((r) => r.fact.text);
    assert.deepEqual([run.count, texts, idsOf(run.value, false)], [sqlCount, wantFail, [aF[1]!.id]]);
    assert.match(String(errs[0]), re);
  }
});
