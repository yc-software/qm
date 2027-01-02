import { channelPair, privateRoom, storeChannels } from "./support/directory-fixtures.ts";
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { orgId as configOrgId } from "../src/config.ts";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { withSignInMembers } from "../src/directory/sign-in-members.ts";
import type { FileArtifactStore } from "../src/files/file-artifact-store.ts";
import { renderRecall } from "../src/memory/cross-scope.ts";
import { hashId } from "../src/util/crypto.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { memoryRecallDelta } from "../src/memory/recall-delta.ts";
import { createSemanticMemoryService, memoryRecallQuery } from "../src/memory/semantic-recall.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { configStoreMaps, createConfigStore } from "../src/resolution/config-store.ts";
import { resolveTurnContext } from "../src/resolution/turn-context.ts";
import { storedItem, type Item } from "../src/sessions/items.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { personalScope, scopeId, type Resolution, type ScopeId, type Session } from "../src/types.ts";
import { testMigratedDatabaseUrl } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

type TurnOver = Partial<Parameters<typeof resolveTurnContext>[0]>;
const ORG = configOrgId();
const ORG_SCOPE = scopeId("org", ORG);
const ALICE = "alice@acme.com";
const BOB = "bob@acme.com";
const ALICE_PERSONAL = personalScope(ALICE);
const AT = Date.UTC(2026, 11, 1, 12, 0, 0);
const INACTIVE = new Set(["guest@acme.com", "deactivated@acme.com", "dead-owner@acme.com"]);
const TXN_SQL = new Set(["BEGIN", "COMMIT", "ROLLBACK"]);
const p = (id: string, type: "internal" | "guest" = "internal") => ({ id, type });
const atScope = (s: ScopeId): TurnOver => ({ targetScope: s, audienceScopeId: s });
const has = (text: string, words: string, ctx = "") => {
  for (const w of words.split(" ")) assert.ok(text.includes(w), `${ctx} missing ${w}`);
};
const lacks = (text: string, words: string, ctx = "") => {
  for (const w of words.split(" ")) assert.ok(!text.includes(w), `${ctx} leaked ${w}`);
};

async function countSql<T>(fn: () => Promise<T>): Promise<{ value: T; count: number }> {
  let count = 0;
  const orig = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const s = (
      typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text ?? "")
    ).trim();
    if (s && !TXN_SQL.has(s) && !s.startsWith("SELECT set_config(")) count++;
    return (orig as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof orig;
  try {
    return { value: await fn(), count };
  } finally {
    pg.Client.prototype.query = orig;
  }
}

function fixture() {
  const url = testMigratedDatabaseUrl();
  const maps = createPostgresMapFactory(url);
  const db = maps.pool.forTenant(tenant);
  const directoryRaw = createPostgresDirectoryStore(url);
  const directory = withSignInMembers(directoryRaw, {
    identity: {
      classify: (id) => p(id, INACTIVE.has(id.toLowerCase()) ? "guest" : "internal"),
      listExternalMembers: async () => [],
    },
  });
  const surfaceCache = createPostgresSurfaceCache(url);
  const pgMemory = createPostgresMemoryService(url);
  const config = createConfigStore(ORG, { ...configStoreMaps((n) => maps.map(n)), defaultSharingPosture: "isolated" });
  const seed = (sql: string) => db.transaction((c) => c.query(sql));
  const noRooms: TurnOver = { directory: { ...directory, memberRecallRooms: undefined }, surfaceCache: undefined };
  const runTurn = async (
    memory: MemoryService,
    msg: string,
    ov: TurnOver = {},
    opt: { sid?: string; at?: number; history?: Item[]; query?: string; readOnlyScopeIds?: ScopeId[] } = {},
  ) => {
    const actor = ov.actor ?? p(ALICE);
    const targetScope = ov.targetScope ?? personalScope(actor.id);
    const ctx = await resolveTurnContext({
      tenant,
      actor,
      audience: ov.audience ?? [actor],
      audienceScopeId: ov.audienceScopeId ?? targetScope,
      acl: { sharedOfKindForAudience: async () => [], find: async () => [] },
      targetScope,
      personAuthority: ov.personAuthority ?? true,
      sessions: { listByParticipant: async () => [] as Session[] },
      isCurrentSharedScopeMember: async () => false,
      directory,
      surfaceCache,
      config,
      resolution: {
        writableScopeId: targetScope,
        readOnlyScopeIds: opt.readOnlyScopeIds ?? [ORG_SCOPE],
        orgScopeId: ORG_SCOPE,
        sharingPosture: "isolated",
        grantedHandles: [],
      } as unknown as Resolution,
      memoryPolicy: { recall: "visible", capture: "writable", card: "on" },
      useMemory: true,
      ownScopeBotWork: ov.ownScopeBotWork ?? false,
      memory,
      files: {} as FileArtifactStore,
      ...ov,
    });
    const snap = await ctx.memorySnapshot(opt.sid);
    const rec = await ctx.recallMemory(
      opt.query ?? msg,
      Promise.resolve(snap.loaded),
      undefined,
      msg,
      opt.sid ?? "s-1",
      opt.at ?? AT + 100,
      {
        history: opt.history ?? [],
        message: msg,
      },
    );
    return {
      ctx,
      out: renderRecall(rec, ctx.memoryLabels),
      delta: memoryRecallDelta(rec, opt.history ?? [], snap.held, ctx.memoryLabels, [], [], snap.heldMessages),
    };
  };
  const close = async () => (await surfaceCache.close(), await maps.pool.close());
  return { url, db, seed, directoryRaw, surfaceCache, pgMemory, config, noRooms, runTurn, close };
}

test("v2 DM room recall outcomes, prior delta, freshness, and no external routing on real Postgres RLS", async (t) => {
  const f = fixture();
  t.after(f.close);
  const extCalls: string[] = [];
  const spy: MemoryService = {
    recall: async (s) => (extCalls.push(s), []),
    query: async (s) => (extCalls.push(s), []),
    capture: async () => 0,
    read: async (s) => (extCalls.push(s), ""),
  };
  const routed = createRoutedMemoryService({
    providers: { default: f.pgMemory, external: spy },
    routes: [
      {
        provider: "default",
        scopes: ["personal", "org", "team", "channel", "group"],
        capture: "automatic",
        manage: true,
      },
      { provider: "external", scopes: ["channel", "group"], recall: true, capture: "off", manage: false },
    ],
  });
  await f.seed(`
    INSERT INTO directory_members(org_id,principal_id,display_name,display_name_lc,type,slack_id) VALUES
      ('${ORG}','${ALICE}','Alice','alice','internal','U-ALICE'),('${ORG}','${BOB}','Bob','bob','internal','U-BOB'),
      ('${ORG}','admin@acme.com','Admin','admin','internal','U-ADMIN'),('${ORG}','guest@acme.com','Guest','guest','guest','U-GUEST');
    INSERT INTO directory_channels(org_id,channel_id,name,name_lc,is_private,is_external,roster_known,observed_at) VALUES
      ('${ORG}','CPUB','pub','pub',false,false,true,${AT}),('${ORG}','CPRIV','priv','priv',true,false,true,${AT}),
      ('${ORG}','COUT','outside','outside',false,false,true,${AT}),('${ORG}','CUNK','unknown','unknown',true,false,false,${AT}),
      ('${ORG}','CPERS','persona-room','persona-room',false,false,true,${AT}),('${ORG}','CEXT','connect','connect',false,true,true,${AT});
    INSERT INTO directory_channel_members(org_id,channel_id,principal_id) VALUES
      ('${ORG}','CPUB','U-ALICE'),('${ORG}','CPRIV','${ALICE}'),('${ORG}','COUT','U-BOB'),
      ('${ORG}','CUNK','U-ALICE'),('${ORG}','CPERS','U-ALICE'),('${ORG}','CEXT','U-ALICE');
    INSERT INTO directory_groups(org_id,group_id,surface,roster_known) VALUES ('${ORG}','GMPIM','slack',true);
    INSERT INTO directory_group_members(org_id,group_id,principal_id) VALUES ('${ORG}','GMPIM','U-ALICE');
    INSERT INTO memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
      ('${ALICE_PERSONAL}','ALICE_OWN_FACT espresso','ordinary',ARRAY['${ALICE_PERSONAL}'],false,${AT},${AT}),
      ('${ALICE_PERSONAL}','DERIVED_PRIV_NOTE yard from priv','ordinary',ARRAY['${ALICE_PERSONAL}','channel:CPRIV'],false,${AT},${AT}),
      ('channel:CPUB','CPUB_NOTE Dana named Sam yard lead','ordinary',ARRAY['channel:CPUB'],false,${AT},${AT}),
      ('channel:CPRIV','CPRIV_NOTE yard budget approved','ordinary',ARRAY['channel:CPRIV'],false,${AT},${AT}),
      ('channel:COUT','COUT_NOTE yard outsider secret','ordinary',ARRAY['channel:COUT'],false,${AT},${AT}),
      ('channel:CUNK','CUNK_NOTE yard unknown roster','ordinary',ARRAY['channel:CUNK'],false,${AT},${AT}),
      ('persona:ops','CPERS_PERSONA_NOTE yard persona note','ordinary',ARRAY['persona:ops'],false,${AT},${AT}),
      ('group:GMPIM','GMPIM_NOTE yard mpim decision','ordinary',ARRAY['group:GMPIM'],false,${AT},${AT});
    INSERT INTO channel_messages(org_id,container,ts,text,created_at) VALUES
      ('${ORG}','CPUB','100.1','CPUB_MSG yard badge oak-7',${AT + 1}),('${ORG}','CPRIV','100.2','CPRIV_MSG yard gate pin',${AT + 2}),
      ('${ORG}','COUT','100.3','COUT_MSG yard outside msg',${AT + 3}),('${ORG}','CUNK','100.4','CUNK_MSG yard unknown msg',${AT + 4}),
      ('${ORG}','CPERS','100.5','CPERS_MSG yard persona msg',${AT + 5}),('${ORG}','CEXT','100.8','CEXT_MSG yard slack connect',${AT + 6}),
      ('${ORG}','GMPIM','100.6','GMPIM_MSG yard mpim msg',${AT + 7}),('${ORG}','D9001','100.7','DM_OTHER_MSG yard dm leak',${AT + 8});
    INSERT INTO channel_state(org_id,container,kind,updated_at) VALUES
      ('${ORG}','CPUB','channel',${AT}),('${ORG}','GMPIM','group',${AT}),('${ORG}','D9001','dm',${AT});
    INSERT INTO sessions(id,type,scope_id,thread_ref,created_at) VALUES ('s-shared','dm','${ALICE_PERSONAL}','dm:alice:s',1);
    INSERT INTO session_shares(id,json) VALUES ('tok-s','{"token":"tok-s","sessionId":"s-shared","audience":"internal"}'::jsonb);
  `);

  let readable = ["ops", "other"];
  const personas = {
    summaries: async () => readable.map((id) => ({ id, name: id, description: "" })),
    readableScopes: async () => new Set<ScopeId>(),
  };
  await f.seed(
    `INSERT INTO project_bot_map(project_id,bot_id,action) VALUES ('old-ops','ops','create');
    INSERT INTO memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
    ('${ALICE_PERSONAL}','FROM_OPS yard decision','ordinary',ARRAY['persona:ops'],false,${AT},${AT}),
    ('${ALICE_PERSONAL}','OTHER_SOURCE yard decision','ordinary',ARRAY['persona:ops','persona:other'],false,${AT},${AT})`,
  );
  const worn = (await f.runTurn(f.pgMemory, "yard", { personas }, { readOnlyScopeIds: [ORG_SCOPE, "persona:ops"] }))
    .ctx;
  assert.equal((await worn.searchMemory("yard"))?.hits.filter((h) => h.includes("CPERS_PERSONA_NOTE")).length, 1);
  const botDm = (await f.runTurn(f.pgMemory, "yard", { personas })).ctx;
  assert.match((await botDm.readMemory("persona:ops")) ?? "", /CPERS_PERSONA_NOTE/);
  assert.match((await botDm.readMemory(ALICE_PERSONAL)) ?? "", /FROM_OPS/);
  assert.match((await botDm.readMemory(ALICE_PERSONAL)) ?? "", /OTHER_SOURCE/);
  readable = ["ops"];
  assert.doesNotMatch((await botDm.readMemory(ALICE_PERSONAL)) ?? "", /OTHER_SOURCE/);
  const shared = (await f.runTurn(f.pgMemory, "yard", { personas }, { sid: "s-shared" })).ctx;
  assert.equal(await shared.readMemory("persona:ops"), null);
  readable = [];
  assert.equal(await botDm.readMemory("persona:ops"), null);
  assert.doesNotMatch((await botDm.readMemory(ALICE_PERSONAL)) ?? "", /FROM_OPS/);

  const t1 = await f.runTurn(routed, "yard", {
    personas: {
      summaries: () => Promise.reject(new Error("Bot list unavailable")),
      readableScopes: async () => new Set<ScopeId>(),
    },
  });
  const dm = t1.ctx;
  assert.deepEqual(dm.memoryAccess?.read, [ALICE_PERSONAL, ORG_SCOPE]);
  assert.deepEqual(dm.baseRecallScopes, [ALICE_PERSONAL, ORG_SCOPE]);
  assert.equal(dm.memoryAccess?.write, ALICE_PERSONAL);
  lacks((await f.runTurn(routed, "")).out, "CPUB_ CPRIV_", "empty");
  has(
    t1.out,
    "ALICE_OWN_FACT DERIVED_PRIV_NOTE CPUB_NOTE CPUB_MSG CPRIV_NOTE CPRIV_MSG GMPIM_NOTE GMPIM_MSG CPERS_MSG CEXT_MSG",
    "dm",
  );
  lacks(t1.out, "COUT_NOTE COUT_MSG CUNK_NOTE CUNK_MSG CPERS_PERSONA_NOTE DM_OTHER_MSG", "dm");
  assert.ok((await dm.searchMemory("yard"))!.hits.some((h) => h.includes("CPUB_NOTE") || h.includes("CPUB_MSG")));
  assert.ok(((await dm.readMemory("channel:CPUB")) ?? "").includes("CPUB_NOTE"));
  assert.equal(await dm.readMemory("channel:COUT"), null);
  await assert.rejects(() => dm.memory.edit!("channel:CPUB", [{ id: "1", text: "nope" }]));
  await assert.rejects(() => dm.memory.delete!("channel:CPUB", ["1"]));
  assert.deepEqual(extCalls, []);

  installPrincipalLinks({
    canonical: (k) => (k === ALICE ? "oidc|alice" : undefined),
    aliases: (k) => (k === "oidc|alice" ? [ALICE] : []),
    userId: () => undefined,
    claim: () => {},
  });
  try {
    const web = await f.runTurn(routed, "yard", { actor: p("oidc|alice") });
    has(web.out, "CPUB_NOTE CPRIV_MSG", "web-alias");
  } finally {
    installPrincipalLinks(null);
  }

  const denied: Array<[string, TurnOver, string?]> = [
    ["bot-work", { ownScopeBotWork: true }],
    ["other-speaker", { actor: p(BOB), ...atScope(ALICE_PERSONAL) }],
    ["no-authority", { personAuthority: false }],
    ["shared-audience", { audience: [p(ALICE), p(BOB)] }],
    ["shared-session", {}, "s-shared"],
    ["guest", { actor: p("guest@acme.com", "guest") }],
    ["deactivated", { actor: p("deactivated@acme.com") }],
    ["org-admin-nonmember", { actor: p("admin@acme.com") }],
    ["channel-turn", atScope("channel:CPUB")],
    ["group-turn", atScope("group:GMPIM")],
  ];
  for (const [name, overrides, sid] of denied) {
    const { ctx, out } = await f.runTurn(routed, "yard", overrides, { sid });
    if (name.endsWith("-turn")) lacks(out, "ALICE_OWN_FACT CPRIV_NOTE", name);
    else {
      lacks(out, "CPUB_NOTE CPUB_MSG CPRIV_NOTE CPRIV_MSG GMPIM_NOTE", name);
      assert.equal(await ctx.readMemory("channel:CPUB"), null, name);
    }
  }
  for (const iso of ["channel:CPUB", ALICE_PERSONAL, ORG_SCOPE] as const) {
    await f.config.setSharingPosture(iso, "isolated");
    const { out } = await f.runTurn(routed, "yard");
    lacks(out, "CPUB_NOTE CPUB_MSG", iso);
    assert.equal(out.includes("CPRIV_NOTE"), iso === "channel:CPUB", iso);
    await f.config.clearSharingPosture(iso);
  }

  assert.ok(
    t1.delta.record.shown.some((s) => s.scope === "channel:CPUB" && s.container === "CPUB" && s.ts === "100.1"),
  );
  const h1: Item[] = [
    storedItem(
      { kind: "UserMessage", text: "yard", body: { memoryRecall: JSON.parse(JSON.stringify(t1.delta.record)) } },
      { sessionId: "s-1", seq: 1, createdAt: AT + 100 },
    ),
  ];
  assert.equal((await f.runTurn(routed, "zzzznomatch", {}, { at: AT + 200, history: h1 })).delta.text, "");
  await f.surfaceCache.ingest([
    { container: "CPUB", ts: "100.1", text: "CPUB_MSG_EDITED yard badge oak-9", editedAt: AT + 250 },
  ]);
  assert.ok((await f.runTurn(routed, "yard", {}, { at: AT + 300, history: h1 })).out.includes("CPUB_MSG_EDITED"));
  await f.surfaceCache.ingest([{ container: "CPUB", ts: "100.1", text: "", deleted: true, createdAt: AT + 350 }]);
  const t4 = await f.runTurn(routed, "yard", {}, { at: AT + 400, history: h1 });
  has(t4.out, "CPUB_NOTE", "deleted");
  lacks(t4.out, "CPUB_MSG", "deleted");
  assert.ok(t4.delta.text.includes("earlier fact was consolidated or removed"));

  await storeChannels(
    f.directoryRaw,
    [privateRoom("CPRIV", "priv")],
    [],
    AT + 500,
    ["CPRIV"],
    [channelPair("CPRIV", ALICE)],
    true,
  );
  assert.equal(await t4.ctx.readMemory("channel:CPRIV"), null);
  assert.ok(!(await t4.ctx.searchMemory("CPRIV_NOTE"))!.hits.some((h) => h.includes("CPRIV_NOTE")));
  const t5 = await f.runTurn(routed, "yard", {}, { at: AT + 600, history: h1 });
  lacks(t5.out, "CPRIV_NOTE CPRIV_MSG DERIVED_PRIV_NOTE", "removed");
  assert.ok(t5.delta.text.includes("no longer included"));
});

test("1/10/100 distractor rooms preserve personal facts and bound feature SQL (<=3 normal/embed-fail, <=4 vector-SQL-fail)", async (t) => {
  const f = fixture();
  const vecStore = createPostgresVectorStore(f.url);
  t.after(async () => (await vecStore.close(), await f.close()));
  await f.seed(`
    INSERT INTO directory_members(org_id,principal_id,display_name,display_name_lc,type,slack_id)
      VALUES ('${ORG}','${ALICE}','Alice','alice','internal','U-ALICE');
    INSERT INTO directory_channels(org_id,channel_id,name,name_lc,is_private,roster_known,observed_at)
      SELECT '${ORG}','CS'||lpad(g::text,3,'0'),'scale-'||g,'scale-'||g,(g%2=1),true,${AT} FROM generate_series(0,99) g;
    INSERT INTO memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at)
      SELECT 'channel:CS'||lpad(g::text,3,'0'),'Distractor room '||g||' weekly backlog','ordinary',
             ARRAY['channel:CS'||lpad(g::text,3,'0')],false,${AT}::bigint+g,${AT}::bigint+g FROM generate_series(0,99) g
      UNION ALL VALUES
        ('${ALICE_PERSONAL}','ALICE_PERSONAL_FACT espresso','ordinary',ARRAY['${ALICE_PERSONAL}'],false,${AT},${AT}),
        ('${ALICE_PERSONAL}','ALICE_TZ Pacific time','ordinary',ARRAY['${ALICE_PERSONAL}'],false,${AT + 1},${AT + 1}),
        ('channel:CS000','TARGET_ROOM_NOTE Dana named Sam yard lead','ordinary',ARRAY['channel:CS000'],false,${AT + 500},${AT + 500});
    INSERT INTO channel_messages(org_id,container,ts,text,created_at)
      SELECT '${ORG}','CS'||lpad(g::text,3,'0'),'200.'||g,'Distractor chatter '||g||' standup',${AT}::bigint+g FROM generate_series(0,99) g
      UNION ALL VALUES ('${ORG}','CS000','201.0','TARGET_ROOM_MSG Oakland yard badge oak-77',${AT + 500});
  `);
  await vecStore.put(
    (await f.db.q("SELECT id, scope_id, text FROM memory_facts WHERE deleted_at IS NULL")).map((r) => ({
      scope: String(r.scope_id),
      model: "scale",
      factId: String(r.id),
      hash: hashId([String(r.text)], 64),
      vector: String(r.text).includes("TARGET_ROOM_NOTE") || String(r.text).includes("ALICE_") ? [1, 0] : [0, 1],
    })),
  );
  const embedder = { id: "scale", embed: async (ts: string[]) => ts.map(() => [1, 0]) };
  const failEmbed = { id: "scale", embed: async () => Promise.reject(new Error("embed down")) };
  const failVec = {
    ...vecStore,
    searchRoomNotes: async () => (await f.db.q("SELECT '[1,0]'::vector <=> '[1,0,0]'::vector"), []),
  };
  const errors: string[] = [];
  const errOpt = { onError: (e: unknown) => errors.push(String(e)) };
  const sem = (get: Parameters<typeof createSemanticMemoryService>[1], vs = vecStore, o?: typeof errOpt) =>
    createSemanticMemoryService(f.pgMemory, get, vs, o);
  const modes = [
    ["fts", 3, sem(async () => undefined)],
    ["vector", 3, sem(async () => embedder)],
    ["embed-fail", 3, sem(async () => failEmbed, vecStore, errOpt)],
    ["vector-sql-fail", 4, sem(async () => embedder, failVec, errOpt)],
  ] as const;
  const msg = "What did Dana say the Oakland yard lead badge is?";
  const qOpt = { sid: "s-scale", at: AT + 2000, query: memoryRecallQuery(msg, []) };
  const setRooms = (n: number) =>
    f.seed(`DELETE FROM directory_channel_members WHERE org_id='${ORG}';
      INSERT INTO directory_channel_members(org_id,channel_id,principal_id)
        SELECT '${ORG}','CS'||lpad(g::text,3,'0'),'U-ALICE' FROM generate_series(0,${n - 1}) g;`);
  await setRooms(1);
  await f.runTurn(modes[1][2], msg, {}, qOpt);
  const base = new Map<string, number>();
  for (const [name, , mem] of modes) {
    const { count } = await countSql(() => f.runTurn(mem, msg, f.noRooms, qOpt));
    assert.ok(count >= 2, `${name} base=${count}`);
    base.set(name, count);
  }
  for (const n of [1, 10, 100] as const) {
    await setRooms(n);
    for (const [name, limit, mem] of modes) {
      errors.length = 0;
      const { value: res, count } = await countSql(() => f.runTurn(mem, msg, {}, qOpt));
      const added = count - base.get(name)!;
      assert.ok(added >= 1 && added <= limit, `n=${n} ${name}: total=${count} base=${base.get(name)} added=${added}`);
      has(res.out, "ALICE_PERSONAL_FACT ALICE_TZ TARGET_ROOM_NOTE TARGET_ROOM_MSG", `n=${n} ${name}`);
      assert.ok(res.out.length <= 6000);
      if (name.includes("fail")) assert.ok(errors.length >= 1, name);
    }
  }
});
