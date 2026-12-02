import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createSemanticMemoryService, memoryRecallQuery, RECALL_LIMIT } from "../src/memory/semantic-recall.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { createRegistryMemoryService } from "../src/memory/registry-memory.ts";
import { factHash } from "../src/memory/facts.ts";
import type { MemoryRecallContext, MemoryService, RoomNoteRow, RoomNotesInput } from "../src/memory/memory-service.ts";
import { storedItem, type NewItem } from "../src/sessions/items.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { emptyMemoryRegistry } from "./support/memory-registry.ts";
import { testTenant } from "./support/test-tenant.ts";

const URL = process.env.DATABASE_URL;
const AT = Date.UTC(2026, 9, 1, 12, 0, 0);
const idsOf = (rows: readonly RoomNoteRow[], m: boolean) => rows.filter((r) => r.matched === m).map((r) => r.fact.id);
const notes = (svc: MemoryService, over: Partial<RoomNotesInput>, ctx?: MemoryRecallContext) =>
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

test("memoryRecallQuery, RECALL_LIMIT, and router/registry default-only roomNotes", async () => {
  assert.equal(RECALL_LIMIT, 100);
  const item = (seq: number, raw: NewItem) => storedItem(raw, { sessionId: "s", seq, createdAt: AT });
  const hist = [item(1, { kind: "UserMessage", text: "alpha" }), item(2, { kind: "AgentMessage", text: "beta" })];
  assert.equal(memoryRecallQuery("yard lead", hist), "user: alpha\nassistant: beta\nCurrent message: yard lead");
  assert.equal(memoryRecallQuery("yard lead", hist, false), "alpha\nbeta\nyard lead");
  const calls: string[] = [];
  const stub = (n: string): MemoryService => ({
    recall: async (s) => (calls.push(`${n}:recall:${s}`), []),
    capture: async () => 0,
    query: async () => [],
    read: async () => "",
    roomNotes: async (i) => (calls.push(`${n}:roomNotes:${i.scopes.join(",")}`), []),
  });
  const r1 = { provider: "default", scopes: ["personal"] as const };
  const r2 = { provider: "ext", scopes: ["channel"] as const };
  const routed = createRoutedMemoryService({ providers: { default: stub("d"), ext: stub("e") }, routes: [r1, r2] });
  await notes(routed, { scopes: ["channel:C1"], allowed: ["channel:C1"], query: "x" });
  await routed.recall("channel:C1");
  assert.deepEqual(calls, ["d:roomNotes:channel:C1", "e:recall:channel:C1"]);
  calls.length = 0;
  let regReads = 0;
  const registry = { ...emptyMemoryRegistry, current: async () => (regReads++, emptyMemoryRegistry.current()) };
  const reg = createRegistryMemoryService({ defaultMemory: stub("d"), registry });
  await notes(reg, { scopes: ["channel:C2"], allowed: ["channel:C2"], query: "x" });
  assert.deepEqual([regReads, calls], [0, ["d:roomNotes:channel:C2"]]);
});

test(
  "pg + semantic roomNotes: FTS, disclosure, priorIds, readScope, tenant, vectors, retry",
  { skip: !URL },
  async (t) => {
    const tag = randomUUID().slice(0, 8);
    const [base, index] = [createPostgresMemoryService(URL!), createPostgresVectorStore(URL!)];
    const client = new pg.Client({ connectionString: URL! });
    await client.connect();
    t.after(async () => (await client.end(), await index.close()));
    const ch = (k: string) => scopeId("channel", `${k}-${tag}`);
    const [pub, priv, out, noHome] = [ch("pub"), ch("priv"), ch("out"), ch("noHome")];
    const ins = `INSERT INTO memory_facts(scope_id, text, sensitivity, sources, source_unknown, session_id, created_at, updated_at, deleted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8) RETURNING id`;
    const seed = async (a: unknown[]) => String((await client.query(ins, a)).rows[0]!.id);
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
    ];
    const ids: Record<string, string> = {};
    for (const [k, a] of rows) ids[k] = await seed(a);
    const priorOld = await seed([pub, `unrelated (${tag})`, "ordinary", [pub], false, null, AT, null]);
    await base.facts!(pub);
    const scopes = [pub, priv, noHome];
    const allowed = [pub, priv];
    const priorIds = [priorOld, ids.best!, ids.deletedNo!, ids.leakedNo!, ids.sameSessNo!, "brain:x", "#9"];
    const q = "what did Dana say the new yard lead O'Reilly\\path is?";
    const res = await countSql(() => notes(base, { scopes, allowed, query: q, priorIds, sessionId: "S1" }));
    const matched = idsOf(res.value, true);
    assert.deepEqual([res.count, matched[0]], [1, ids.best]);
    for (const [k, , ok] of rows) assert.equal(matched.includes(ids[k]!), ok, k);
    const wantUn = [ids.sameSessNo!, priorOld].sort((a, b) => Number(BigInt(a) - BigInt(b)));
    assert.deepEqual(idsOf(res.value, false), wantUn);
    const stopRows = await notes(base, { scopes, allowed, query: "the and of", priorIds: [priorOld] });
    assert.deepEqual(idsOf(stopRows, false), [priorOld]);
    const readRows = await notes(base, { scopes: [pub, priv], allowed, limit: 2, readScope: pub });
    assert.ok(readRows.length === 2 && readRows.every((r) => r.scope === pub && r.matched));
    assert.deepEqual(await notes(base, { scopes: [pub], allowed, readScope: priv }), []);
    const otherId = randomUUID();
    await client.query("INSERT INTO tenants(id) VALUES ($1)", [otherId]);
    const tIns = `INSERT INTO memory_facts(tenant_id, scope_id, text, sensitivity, sources, source_unknown, created_at, updated_at) VALUES ($1,$2,$3,'ordinary',$4,false,$5,$5)`;
    await client.query(tIns, [otherId, pub, `other tenant yard lead (${tag})`, [pub], AT]);
    const ownRows = await notes(base, { scopes: [pub], allowed: [pub], query: "yard lead" });
    assert.ok(ownRows.every((r) => !r.fact.text.includes("other tenant")));
    const qPub = { scopes: [pub], allowed: [pub], query: "yard lead" };
    assert.equal((await withTenant(otherId, (tok) => notes(base, { ...qPub, tenant: tok }))).length, 1);
    const hundred = Array.from({ length: 100 }, (_, i) => ch(`r${i}`));
    for (const r of hundred) await seed([r, `distractor ${r}`, "ordinary", [r], false, null, AT, null]);
    await seed([hundred[99]!, `zirconium crane (${tag})`, "ordinary", [hundred[99]!], false, null, AT, null]);
    const bulk = await countSql(() => notes(base, { scopes: hundred, allowed: hundred, query: "zirconium crane" }));
    assert.deepEqual([bulk.count, bulk.value.map((r) => r.scope)], [1, [hundred[99]]]);
    const [me, rA, rB] = [personalScope(`u-${tag}`), ch("sA"), ch("sB")];
    await base.capture(me, ["own browser preference"], AT);
    await base.capture(rA, ["older semantic match", "room distractor"], AT);
    await base.capture(rB, ["editable semantic fact", "fresh unindexed crane note"], AT + 10);
    const [myF, aF, bF] = await Promise.all([base.facts!(me), base.facts!(rA), base.facts!(rB)]);
    const model = `rm-${tag}`;
    await index.put([
      { scope: me, model, factId: myF[0]!.id, hash: factHash(myF[0]!.text), vector: [1, 0] },
      { scope: rA, model, factId: aF[0]!.id, hash: factHash(aF[0]!.text), vector: [1, 0] },
      { scope: rA, model, factId: aF[1]!.id, hash: factHash(aF[1]!.text), vector: [0, 1] },
      { scope: rB, model, factId: bF[0]!.id, hash: factHash(bF[0]!.text), vector: [1, 0] },
    ]);
    await base.edit!(rB, [{ id: bF[0]!.id, text: "edited unrelated wording" }]);
    let resolves = 0;
    const embedded: string[][] = [];
    const embedder = { id: model, embed: async (ts: string[]) => (embedded.push(ts), ts.map(() => [1, 0])) };
    const sem = createSemanticMemoryService(base, async () => (++resolves, embedder), index);
    const ctx: MemoryRecallContext = { query: "user: hi\nCurrent message: verify crane" };
    const both = { scopes: [rA, rB], allowed: [rA, rB] };
    const qSem = { ...both, query: "verify crane", priorIds: [aF[1]!.id] };
    const [personal, room] = await Promise.all([sem.recall(me, ctx), notes(sem, qSem, ctx)]);
    assert.deepEqual([personal.length, resolves, embedded], [1, 1, [["user: hi\nCurrent message: verify crane"]]]);
    assert.deepEqual([idsOf(room, true), idsOf(room, false)], [[aF[0]!.id, bF[1]!.id], [aF[1]!.id]]);
    const semSeq = await countSql(() => notes(sem, { ...both, query: "verify crane" }, ctx));
    const semRead = await countSql(() => notes(sem, { scopes: [rA], allowed: [rA], limit: 5, readScope: rA }));
    assert.deepEqual([semSeq.count, semRead.count, resolves], [1, 1, 1]);
    await base.capture(rA, ["very old crane fact"], AT - 1000);
    await base.capture(rA, ["newest distractor in A"], AT + 500);
    await base.capture(rB, ["newest crane update in B"], AT + 500);
    const failQ = { ...both, query: "crane", priorIds: [aF[1]!.id], limit: 2 };
    const embErr = async () => ({ id: model, embed: async () => Promise.reject(new Error("embed timeout")) });
    const okEmb = async () => ({ id: model, embed: async () => [[1, 0]] });
    const badIdx = { ...index, searchRoomNotes: async () => (await client.query("SELECT 1 / 0"), []) };
    const fails = [
      [embErr, index, 1, /embed timeout/],
      [okEmb, badIdx, 2, /division by zero/],
    ] as const;
    for (const [emb, idx, sqlCount, re] of fails) {
      const errs: unknown[] = [];
      const svc = createSemanticMemoryService(base, emb, idx, { onError: (e) => errs.push(e) });
      const run = await countSql(() => notes(svc, failQ));
      const texts = run.value.filter((r) => r.matched).map((r) => r.fact.text);
      assert.deepEqual(
        [run.count, texts, idsOf(run.value, false)],
        [sqlCount, ["newest crane update in B"], [aF[1]!.id]],
      );
      assert.match(String(errs[0]), re);
    }
  },
);
