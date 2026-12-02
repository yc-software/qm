import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { orgId as configOrgId } from "../src/config.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { withSignInMembers } from "../src/directory/sign-in-members.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { renderRecall } from "../src/memory/cross-scope.ts";
import { factHash } from "../src/memory/facts.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { memoryRecallDelta } from "../src/memory/recall-delta.ts";
import { createSemanticMemoryService, memoryRecallQuery } from "../src/memory/semantic-recall.ts";
import { createPostgresAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createProjectStore, projectScopeId, type Project } from "../src/projects/project-store.ts";
import { configStoreMaps, createConfigStore } from "../src/resolution/config-store.ts";
import { resolveTurnContext } from "../src/resolution/turn-context.ts";
import { storedItem, type Item } from "../src/sessions/items.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { personalScope, scopeId, type Resolution, type ScopeId, type Session } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { APP_ROLE, boundUrl, testTenant as tenant } from "./support/test-tenant.ts";

const ORG = configOrgId();
const ORG_SCOPE = scopeId("org", ORG);
const ALICE = "alice@acme.com";
const BOB = "bob@acme.com";
const ALICE_PERSONAL = personalScope(ALICE);
const AT = Date.UTC(2026, 11, 1, 12, 0, 0);
const INACTIVE = new Set(["guest@acme.com", "deactivated@acme.com", "dead-owner@acme.com"]);
const SKIP_SQL = ["BEGIN", "COMMIT", "ROLLBACK", "SELECT set_config("];
const SKIP_META = ["max_connections", "qm_schema_migrations", "pg_try_advisory_lock"];

function sqlKind(sql: string): "skip" | "feature" | "base" {
  const s = sql.trim();
  if (!s || SKIP_SQL.some((p) => s.startsWith(p)) || SKIP_META.some((m) => s.includes(m))) return "skip";
  if (
    s.includes("bad_vector_dims") ||
    (s.includes("directory_channel_members") && s.includes("directory_group_members") && s.includes("projects")) ||
    (s.includes("FROM channel_messages") && s.includes("prior_only")) ||
    (s.includes("FROM memory_facts") && s.includes("prior_ids"))
  )
    return "feature";
  return "base";
}

async function countPoolSql<T>(fn: () => Promise<T>): Promise<{ value: T; feature: number; base: number }> {
  let feature = 0;
  let base = 0;
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function wrapped(this: unknown, ...args: unknown[]) {
    const first = args[0];
    const kind = sqlKind(
      typeof first === "string" ? first : String((first as { text?: unknown } | undefined)?.text ?? ""),
    );
    if (kind === "feature") feature++;
    else if (kind === "base") base++;
    return orig.apply(this, args);
  };
  try {
    return { value: await fn(), feature, base };
  } finally {
    proto.query = orig;
  }
}

const hasAll = (text: string, tokens: string, ctx = "") => {
  for (const tok of tokens.split(" ")) assert.ok(text.includes(tok), `${ctx} missing ${tok}`);
};
const hasNone = (text: string, tokens: string, ctx = "") => {
  for (const tok of tokens.split(" ")) assert.ok(!text.includes(tok), `${ctx} leaked ${tok}`);
};

async function fixture() {
  const url = boundUrl(testDatabaseUrl(), APP_ROLE);
  const raw = createPgPool(url);
  const maps = createPostgresMapFactory(url);
  const identity = {
    classify: (id: string) => ({
      id,
      type: INACTIVE.has(id.toLowerCase()) ? ("guest" as const) : ("internal" as const),
    }),
    listExternalMembers: async () => [],
  };
  const directoryRaw = createPostgresDirectoryStore(url);
  const directory = withSignInMembers(directoryRaw, { identity });
  const surfaceCache = createPostgresSurfaceCache(url);
  const pgMemory = createPostgresMemoryService(url);
  const files = createPostgresFileArtifactStore(url, createMemoryDurableByteStore());
  const auditLog = createPostgresAuditLog(url);
  const config = createConfigStore(ORG, { ...configStoreMaps((n) => maps.map(n)), defaultSharingPosture: "isolated" });
  const projects = createProjectStore(maps.map<Project>("projects"), {
    advisoryLock: createPostgresAdvisoryLock(raw),
    isActiveMember: (id) => identity.classify(id).type === "internal",
  });
  const acl = createAclStore(createPostgresGrantStore(url), { resolveFiles: (refs) => files.resolveByIds(refs) });
  const putFact = (scope: ScopeId, text: string, sources: ScopeId[] = [scope], at = AT) =>
    raw.q(
      "INSERT INTO memory_facts(scope_id, text, sensitivity, sources, source_unknown, created_at, updated_at) VALUES ($1,$2,'ordinary',$3,false,$4,$4)",
      [scope, text, sources, at],
    );
  const resolveFor = (memory: MemoryService, overrides: Partial<Parameters<typeof resolveTurnContext>[0]> = {}) => {
    const actor = overrides.actor ?? { id: ALICE, type: "internal" as const };
    const targetScope = overrides.targetScope ?? personalScope(actor.id);
    const resolution = {
      writableScopeId: targetScope,
      readOnlyScopeIds: [ORG_SCOPE],
      orgScopeId: ORG_SCOPE,
      sharingPosture: "isolated",
      grantedHandles: [],
    } as unknown as Resolution;
    return resolveTurnContext({
      tenant,
      actor,
      audience: overrides.audience ?? [actor],
      audienceScopeId: overrides.audienceScopeId ?? targetScope,
      acl,
      targetScope,
      personAuthority: overrides.personAuthority ?? true,
      sessions: { listByParticipant: async () => [] as Session[] },
      isCurrentSharedScopeMember: async () => false,
      directory,
      surfaceCache,
      config,
      resolution,
      memoryPolicy: { recall: "visible", capture: "writable", card: "on" },
      useMemory: true,
      ownScopeBotWork: overrides.ownScopeBotWork ?? false,
      memory,
      files,
      auditLog,
      ...overrides,
    });
  };
  const close = async () => {
    await surfaceCache.close();
    await maps.pool.close();
    await raw.close();
  };
  return { url, raw, directoryRaw, surfaceCache, pgMemory, config, projects, putFact, resolveFor, close };
}

test("v2 DM room recall outcomes, prior delta, freshness, and no external routing on real Postgres RLS", async (t) => {
  const f = await fixture();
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
  await f.directoryRaw.replace([
    { principalId: ALICE, displayName: "Alice", type: "internal", slackId: "U-ALICE" },
    { principalId: BOB, displayName: "Bob", type: "internal", slackId: "U-BOB" },
    { principalId: "admin@acme.com", displayName: "Admin", type: "internal", slackId: "U-ADMIN" },
    { principalId: "guest@acme.com", displayName: "Guest", type: "guest", slackId: "U-GUEST" },
  ]);
  const chs: Array<[string, string, boolean, string, boolean?]> = [
    ["CPUB", "pub", false, "U-ALICE"],
    ["CPRIV", "priv", true, ALICE],
    ["COUT", "outside", false, "U-BOB"],
    ["CUNK", "unknown", true, "U-ALICE"],
    ["CPERS", "persona-room", false, "U-ALICE"],
    ["CEXT", "connect", false, "U-ALICE", true],
  ];
  await f.directoryRaw.replaceChannels(
    chs.map(([channelId, name, isPrivate, , isExternal]) => ({
      channelId,
      name,
      isPrivate,
      ...(isExternal ? { isExternal } : {}),
    })),
    chs.map(([channelId, , , principalId]) => ({ channelId, principalId })),
    AT,
    ["CPUB", "CPRIV", "COUT", "CPERS", "CEXT"],
  );
  await f.directoryRaw.replaceGroups([{ groupId: "GMPIM", principalId: "U-ALICE" }], AT, ["GMPIM"], ["GMPIM"]);
  const liveProj = await f.projects.create({ name: "Launch", ownerId: BOB });
  await f.projects.addMember(liveProj.id, BOB, ALICE);
  const deadProj = await f.projects.create({ name: "Dormant", ownerId: BOB });
  await f.projects.addMember(deadProj.id, BOB, ALICE);
  await f.raw.q("UPDATE projects SET json = jsonb_set(json, '{ownerId}', to_jsonb($2::text)) WHERE id = $1", [
    deadProj.id,
    "dead-owner@acme.com",
  ]);
  for (const [scope, text, sources] of [
    [ALICE_PERSONAL, "ALICE_OWN_FACT espresso"],
    [ALICE_PERSONAL, "DERIVED_PRIV_NOTE yard from priv", [ALICE_PERSONAL, "channel:CPRIV"]],
    ["channel:CPUB", "CPUB_NOTE Dana named Sam yard lead"],
    ["channel:CPRIV", "CPRIV_NOTE yard budget approved"],
    ["channel:COUT", "COUT_NOTE yard outsider secret"],
    ["channel:CUNK", "CUNK_NOTE yard unknown roster"],
    ["persona:ops", "CPERS_PERSONA_NOTE yard persona note"],
    ["group:GMPIM", "GMPIM_NOTE yard mpim decision"],
    [projectScopeId(liveProj.id), "PROJ_LIVE_NOTE yard project plan"],
    [projectScopeId(deadProj.id), "PROJ_DEAD_NOTE yard dormant plan"],
  ] as Array<[ScopeId, string, ScopeId[]?]>)
    await f.putFact(scope, text, sources);
  const msgs: Array<[string, string, string, "channel" | "group" | "dm"]> = [
    ["CPUB", "100.1", "CPUB_MSG yard badge oak-7", "channel"],
    ["CPRIV", "100.2", "CPRIV_MSG yard gate pin", "channel"],
    ["COUT", "100.3", "COUT_MSG yard outside msg", "channel"],
    ["CUNK", "100.4", "CUNK_MSG yard unknown msg", "channel"],
    ["CPERS", "100.5", "CPERS_MSG yard persona msg", "channel"],
    ["CEXT", "100.8", "CEXT_MSG yard slack connect", "channel"],
    ["GMPIM", "100.6", "GMPIM_MSG yard mpim msg", "group"],
    ["D9001", "100.7", "DM_OTHER_MSG yard dm leak", "dm"],
  ];
  await f.surfaceCache.ingest(
    msgs.map(([container, ts, text, kind], i) => ({ container, ts, text, kind, createdAt: AT + i + 1 })),
  );
  await f.raw.q(
    "INSERT INTO sessions (id, type, scope_id, thread_ref, created_at) VALUES ('s-shared','dm',$1,'dm:alice:s',1)",
    [ALICE_PERSONAL],
  );
  await f.raw.q("INSERT INTO session_shares (id, json) VALUES ('tok-s',$1::jsonb)", [
    JSON.stringify({ token: "tok-s", sessionId: "s-shared", audience: "internal" }),
  ]);

  const dm = await f.resolveFor(routed);
  assert.deepEqual(dm.memoryAccess?.read, [ALICE_PERSONAL, ORG_SCOPE]);
  assert.deepEqual(dm.baseRecallScopes, [ALICE_PERSONAL, ORG_SCOPE]);
  assert.equal(dm.memoryAccess?.write, ALICE_PERSONAL);
  const snap1 = await dm.memorySnapshot();
  hasNone(
    renderRecall(await dm.recallMemory("", Promise.resolve(snap1.loaded)), dm.memoryLabels),
    "CPUB_ CPRIV_",
    "empty",
  );
  const rec1 = await dm.recallMemory("yard", Promise.resolve(snap1.loaded), undefined, "yard", "s-1", AT + 100, {
    history: [],
    message: "yard",
  });
  const text1 = renderRecall(rec1, dm.memoryLabels);
  hasAll(
    text1,
    "ALICE_OWN_FACT DERIVED_PRIV_NOTE CPUB_NOTE CPUB_MSG CPRIV_NOTE CPRIV_MSG GMPIM_NOTE GMPIM_MSG PROJ_LIVE_NOTE CPERS_MSG CEXT_MSG",
    "dm",
  );
  hasNone(text1, "COUT_NOTE COUT_MSG CUNK_NOTE CUNK_MSG PROJ_DEAD_NOTE CPERS_PERSONA_NOTE DM_OTHER_MSG", "dm");
  assert.ok((await dm.searchMemory("yard"))!.some((h) => h.includes("CPUB_NOTE") || h.includes("CPUB_MSG")));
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
    const webCtx = await f.resolveFor(routed, { actor: { id: "oidc|alice", type: "internal" } });
    hasAll(
      renderRecall(await webCtx.recallMemory("yard"), new Map()),
      "CPUB_NOTE CPRIV_MSG PROJ_LIVE_NOTE",
      "web-alias",
    );
  } finally {
    installPrincipalLinks(null);
  }

  const denied: Array<[string, Partial<Parameters<typeof resolveTurnContext>[0]>, string?]> = [
    ["bot-work", { ownScopeBotWork: true }],
    [
      "other-speaker",
      { actor: { id: BOB, type: "internal" }, targetScope: ALICE_PERSONAL, audienceScopeId: ALICE_PERSONAL },
    ],
    ["no-authority", { personAuthority: false }],
    [
      "shared-audience",
      {
        audience: [
          { id: ALICE, type: "internal" },
          { id: BOB, type: "internal" },
        ],
      },
    ],
    ["shared-session", {}, "s-shared"],
    ["guest", { actor: { id: "guest@acme.com", type: "guest" } }],
    ["deactivated", { actor: { id: "deactivated@acme.com", type: "internal" } }],
    ["org-admin-nonmember", { actor: { id: "admin@acme.com", type: "internal" } }],
    ["channel-turn", { targetScope: "channel:CPUB", audienceScopeId: "channel:CPUB" }],
    ["group-turn", { targetScope: "group:GMPIM", audienceScopeId: "group:GMPIM" }],
    ["project-turn", { targetScope: projectScopeId(liveProj.id), audienceScopeId: projectScopeId(liveProj.id) }],
  ];
  for (const [name, overrides, sid] of denied) {
    const ctx = await f.resolveFor(routed, overrides);
    const snap = await ctx.memorySnapshot(sid);
    const out = renderRecall(await ctx.recallMemory("yard", Promise.resolve(snap.loaded)), ctx.memoryLabels);
    if (name.endsWith("-turn")) hasNone(out, "ALICE_OWN_FACT CPRIV_NOTE", name);
    else {
      hasNone(out, "CPUB_NOTE CPUB_MSG CPRIV_NOTE CPRIV_MSG GMPIM_NOTE PROJ_LIVE_NOTE", name);
      assert.equal(await ctx.readMemory("channel:CPUB"), null, name);
    }
  }
  for (const iso of ["channel:CPUB", ALICE_PERSONAL, ORG_SCOPE] as const) {
    await f.config.setSharingPosture(iso, "isolated");
    const out = renderRecall(await (await f.resolveFor(routed)).recallMemory("yard"), new Map());
    hasNone(out, "CPUB_NOTE CPUB_MSG", iso);
    assert.equal(out.includes("CPRIV_NOTE"), iso === "channel:CPUB", iso);
    await f.config.clearSharingPosture(iso);
  }

  const d1 = memoryRecallDelta(rec1, [], snap1.held, dm.memoryLabels, [], [], snap1.heldMessages);
  assert.ok(d1.record.shown.some((s) => s.scope === "channel:CPUB" && s.container === "CPUB" && s.ts === "100.1"));
  const h1: Item[] = [
    storedItem(
      { kind: "UserMessage", text: "yard", body: { memoryRecall: JSON.parse(JSON.stringify(d1.record)) } },
      { sessionId: "s-1", seq: 1, createdAt: AT + 100 },
    ),
  ];
  const turn = async (msg: string, at: number) => {
    const ctx = await f.resolveFor(routed);
    const snap = await ctx.memorySnapshot();
    const rec = await ctx.recallMemory(msg, Promise.resolve(snap.loaded), undefined, msg, "s-1", at, {
      history: h1,
      message: msg,
    });
    return {
      ctx,
      out: renderRecall(rec, ctx.memoryLabels),
      delta: memoryRecallDelta(rec, h1, snap.held, ctx.memoryLabels, [], [], snap.heldMessages),
    };
  };
  assert.equal((await turn("zzzznomatch", AT + 200)).delta.text, "");
  await f.surfaceCache.ingest([
    { container: "CPUB", ts: "100.1", text: "CPUB_MSG_EDITED yard badge oak-9", editedAt: AT + 250 },
  ]);
  assert.ok((await turn("yard", AT + 300)).out.includes("CPUB_MSG_EDITED"));
  await f.surfaceCache.ingest([{ container: "CPUB", ts: "100.1", text: "", deleted: true, createdAt: AT + 350 }]);
  const t4 = await turn("yard", AT + 400);
  assert.ok(
    !t4.out.includes("CPUB_MSG") &&
      t4.out.includes("CPUB_NOTE") &&
      t4.delta.text.includes("earlier fact was consolidated or removed"),
  );

  await f.directoryRaw.replaceChannels(
    [{ channelId: "CPRIV", name: "priv", isPrivate: true }],
    [],
    AT + 500,
    ["CPRIV"],
    [{ channelId: "CPRIV", principalId: ALICE }],
    true,
  );
  assert.equal(await t4.ctx.readMemory("channel:CPRIV"), null);
  assert.ok(!(await t4.ctx.searchMemory("CPRIV_NOTE"))!.some((h) => h.includes("CPRIV_NOTE")));
  const t5 = await turn("yard", AT + 600);
  hasNone(t5.out, "CPRIV_NOTE CPRIV_MSG DERIVED_PRIV_NOTE", "removed");
  assert.ok(t5.delta.text.includes("no longer included"));
});

test("1/10/100 distractor rooms preserve personal facts and bound feature SQL (<=3 normal/embed-fail, <=4 vector-SQL-fail)", async (t) => {
  const f = await fixture();
  const vecStore = createPostgresVectorStore(f.url);
  t.after(async () => (await vecStore.close(), await f.close()));
  const unitVec = (boost: number) => {
    const v = Array.from({ length: 16 }, (_, i) => (i === 0 ? boost : 0.1));
    const norm = Math.hypot(...v);
    return v.map((x) => x / norm);
  };
  await f.directoryRaw.replace([{ principalId: ALICE, displayName: "Alice", type: "internal", slackId: "U-ALICE" }]);
  await f.pgMemory.capture(ALICE_PERSONAL, ["ALICE_PERSONAL_FACT espresso", "ALICE_TZ Pacific time"], AT);
  const channels = Array.from({ length: 100 }, (_, i) => ({
    channelId: `CS${String(i).padStart(3, "0")}`,
    name: `scale-${i}`,
    isPrivate: i % 2 === 1,
  }));
  for (let i = 0; i < 100; i++)
    await f.putFact(
      scopeId("channel", channels[i]!.channelId),
      `Distractor room ${i} weekly backlog`,
      undefined,
      AT + i,
    );
  await f.putFact("channel:CS000", "TARGET_ROOM_NOTE Dana named Sam yard lead", undefined, AT + 500);
  await f.surfaceCache.ingest([
    ...channels.map((c, i) => ({
      container: c.channelId,
      ts: `200.${i}`,
      text: `Distractor chatter ${i} standup`,
      kind: "channel" as const,
      createdAt: AT + i,
    })),
    {
      container: "CS000",
      ts: "201.0",
      text: "TARGET_ROOM_MSG Oakland yard badge oak-77",
      kind: "channel",
      createdAt: AT + 500,
    },
  ]);
  const allFacts = await f.raw.q("SELECT id, scope_id, text FROM memory_facts WHERE deleted_at IS NULL");
  await vecStore.put(
    allFacts.map((r) => ({
      scope: String(r.scope_id),
      model: "scale-embed",
      factId: String(r.id),
      hash: factHash(String(r.text)),
      vector: unitVec(String(r.text).includes("TARGET_ROOM_NOTE") || String(r.text).includes("ALICE_") ? 5 : 0),
    })),
  );
  const embedder = { id: "scale-embed", embed: async (texts: string[]) => texts.map(() => unitVec(5)) };
  const errors: string[] = [];
  const onError = (e: unknown) => errors.push(String(e));
  const failEmbed = { id: "scale-embed", embed: async () => Promise.reject(new Error("embed down")) };
  const failVec = {
    ...vecStore,
    searchRoomNotes: async () => (await f.raw.q("SELECT '[1,0]'::vector <=> '[1,0,0]'::vector AS bad_vector_dims"), []),
  };
  const modes = [
    ["fts", 3, createSemanticMemoryService(f.pgMemory, async () => undefined, vecStore)],
    ["vector", 3, createSemanticMemoryService(f.pgMemory, async () => embedder, vecStore)],
    ["embed-fail", 3, createSemanticMemoryService(f.pgMemory, async () => failEmbed, vecStore, { onError })],
    ["vector-sql-fail", 4, createSemanticMemoryService(f.pgMemory, async () => embedder, failVec, { onError })],
  ] as const;

  for (const n of [1, 10, 100] as const) {
    await f.directoryRaw.replaceChannels(
      channels,
      channels.slice(0, n).map((c) => ({ channelId: c.channelId, principalId: "U-ALICE" })),
      AT + 1000 + n,
      channels.map((c) => c.channelId),
    );
    for (const [name, limit, mem] of modes) {
      errors.length = 0;
      const run = async () => {
        const ctx = await f.resolveFor(mem);
        const snap = await ctx.memorySnapshot();
        const msg = "What did Dana say the Oakland yard lead badge is?";
        const recalled = await ctx.recallMemory(
          memoryRecallQuery(msg, []),
          Promise.resolve(snap.loaded),
          undefined,
          msg,
          "s-scale",
          AT + 2000,
          { history: [], message: msg },
        );
        return renderRecall(recalled, ctx.memoryLabels);
      };
      if (n === 1 && name === "fts") await run();
      const { value: rendered, feature, base } = await countPoolSql(run);
      assert.ok(base >= 2 && feature <= limit, `n=${n} ${name}: base=${base} feature=${feature} limit=${limit}`);
      hasAll(rendered, "ALICE_PERSONAL_FACT ALICE_TZ TARGET_ROOM_NOTE TARGET_ROOM_MSG", `n=${n} ${name}`);
      assert.ok(rendered.length <= 6000);
      if (name.includes("fail")) assert.ok(errors.length >= 1, name);
    }
  }
});
