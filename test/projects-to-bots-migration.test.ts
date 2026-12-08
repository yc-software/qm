import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "./support/unbound-test.ts";
import { testBareDatabaseUrl, testDatabaseUrl } from "./support/test-database.ts";
import { appUrl, ownerUrl, seedTestTenant } from "./support/test-tenant.ts";
import {
  createPgPool,
  migrateDatabase,
  pgvectorAvailable,
  withPgTransaction,
  type PgPool,
} from "../src/persistence/pg-pool.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { createPostgresAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { createPostgresPersonaStore } from "../src/personas/persona-store.ts";
import { createPersonaService } from "../src/personas/persona-service.ts";
import { createPostgresTeamStore } from "../src/teams/teams.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createPostgresUserStore } from "../src/identity/user-store.ts";
import { createPrincipalLinkService } from "../src/identity/principal-links.ts";
import { createPersonaHandover } from "../src/personas/persona-handover.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresEnvironmentStore, resolveEnvironmentId } from "../src/environments/environment-store.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { createPostgresAdminGrantStore } from "../src/admin/postgres-admin-grant-store.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { cronRef, encodeRef } from "../src/acl/resource-ref.ts";
import {
  createKeychain,
  type KeychainAsk,
  type KeychainCredential,
  type KeychainGrant,
} from "../src/credentials/keychain.ts";
import { deriveConnectorKey, encryptSecret } from "../src/connectors/connector-client-store.ts";
import { createIdentityService, type DeactivationRecord } from "../src/identity/identity-service.ts";
import { type ExternalMember } from "../src/identity/external-members.ts";
import {
  foldPrincipalId,
  foundingUserId,
  installPrincipalLinks,
  principalLinks,
} from "../src/directory/person-refs.ts";
import { ownerPersona, runTrigger } from "../src/triggers/run-trigger.ts";
import { conversationScope } from "../src/resolution/resolution-service.ts";
import { DEFAULT_MEMORY_POLICY, recallMemoryScopes } from "../src/memory/policy.ts";
import { actsAsScope, personalScope, type ScopeId, type TurnRequest } from "../src/types.ts";
import { ambientTenant, withTenant } from "../src/tenants/context.ts";
import { hashId } from "../src/util/crypto.ts";

const [NOW, A, B, C, D] = [Date.now(), "alice@acme.test", "bob@acme.test", "carol@acme.test", "dave@acme.test"];
const [FUT, PAST, SPK, EXT, MATE, EXPM] = [
  NOW + 86_400_000,
  NOW - 60_000,
  "speaker@acme.test",
  "guest-ext@acme.test",
  "mate-ext@acme.test",
  "expm-ext@acme.test",
];
const ISO = new Date(PAST).toISOString();
const MIGRATION_0032 = readFileSync(
  new URL("../db/migrations/0032-migrate-projects-to-bots.sql", import.meta.url),
  "utf8",
);
const CONN_KEY = deriveConnectorKey("synthetic-migration-connector-key");
const KC_KEY = deriveConnectorKey("synthetic-migration-keychain-key");
const HIST_COLS = new Set([
  "audit_log.scope_label",
  "audit_log.resource",
  "audit_log.detail",
  "audit_log.principal_id",
  "session_llm_requests.scope_label",
  "credential_usage.scope_label",
  "egress_events.scope_label",
  "error_events.scope_label",
]);

const ps = (id: string): ScopeId => `group:web-project-${id}` as ScopeId;
const qi = (n: string) => `"${n.replaceAll('"', '""')}"`;
const js = (v: unknown) => JSON.stringify(v).replaceAll("'", "''");
const lines = (s: string) =>
  s
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
const sig = (name: string, caps: string[] = []) =>
  createHmac("sha256", "synthetic-skill-secret")
    .update(JSON.stringify({ name, description: name, requiredCapabilities: [...caps].sort(), body: name }))
    .digest("hex");
const sb = (id: string, backend: string, sc: string, legacy = true) =>
  JSON.parse(
    `{"id":"${id}","backend":"${backend}","ownerScopeId":"${sc}","backingScopeId":"${legacy ? sc : `sandbox-${id}`}","name":"${id}","createdBy":"system","createdAt":"${ISO}","legacy":${legacy},"state":"ready"}`,
  ) as Record<string, unknown>;
const projJ = (id: string, ow: string, ms: string[], x: Record<string, unknown> = {}) =>
  js({ id, orgId: "acme", name: id, ownerId: ow, memberIds: ms, createdAt: PAST, updatedAt: PAST, ...x });
const skJ = (id: string, sc: string, name: string, s: string, by: string, caps: string[] = []) =>
  js({
    id,
    scopeId: sc,
    manifest: { name, description: name, requiredCapabilities: caps, body: name },
    signature: s,
    status: "published",
    createdBy: by,
    version: 1,
    grantedCapabilities: caps,
    approvals: [A],
  });
const swarm = (id: string, sc: string, children: unknown[], x: Record<string, unknown> = {}) => ({
  id,
  scopeId: sc,
  ownerId: A,
  participants: [A],
  createdAt: PAST,
  template: { name: "t" },
  settings: {},
  backend: "e2b",
  members: [{ id, threadRef: `web:${A}:${id}`, depth: 0, context: {}, state: "ready", attempts: 1 }, ...children],
  messages: [],
  spawnRequests: {},
  messageRequests: {},
  notificationCount: 0,
  pending: false,
  ...x,
});
const userSql = (specs: Array<[string, string[]?, boolean?]>) =>
  specs
    .flatMap(([al, ex, off]) => {
      const [f, u] = [foldPrincipalId(al), foundingUserId(foldPrincipalId(al))];
      return [
        `INSERT INTO public.users(id,primary_alias,kind,first_seen_at,source,offboarded_at) VALUES ('${u}','${f}','person',now(),'turn',${off ? "now()-interval '1 minute'" : "NULL"}) ON CONFLICT DO NOTHING;`,
        `INSERT INTO public.user_links(alias_id,user_id,evidence,created_at) VALUES ('${f}','${u}','primary',now()) ON CONFLICT DO NOTHING;`,
        ...(ex ?? []).map(
          (e) =>
            `INSERT INTO public.user_links(alias_id,user_id,evidence,created_at) VALUES ('${foldPrincipalId(e)}','${u}','slack_email',now()) ON CONFLICT DO NOTHING;`,
        ),
      ];
    })
    .join("\n");
const grantSql = (cid: string, gid: string, cOw: string, sc: string, svc: string, gOw = cOw) =>
  `INSERT INTO public.keychain_credentials(id,json) VALUES ('${cid}','${js({ id: cid, ownerId: cOw, orgId: "acme", service: svc, kind: "env", envKey: `${svc.toUpperCase()}_KEY`, secretEnc: encryptSecret(`s-${cid}`, KC_KEY), fingerprint: `fp-${cid}`, createdAt: PAST, updatedAt: PAST })}'); INSERT INTO public.keychain_grants(id,json) VALUES ('${gid}','${js({ id: gid, credentialId: cid, ownerId: gOw, orgId: "acme", audienceScopeId: sc, mode: "standing", purpose: svc, status: "active", createdAt: PAST })}');`;

async function mkEnv(opts: { bare?: boolean; vector?: boolean; tenants?: number } = {}) {
  const ownerDb = ownerUrl(opts.bare ? testBareDatabaseUrl() : testDatabaseUrl()).toString();
  if (opts.bare) await seedTestTenant(ownerDb, { vector: opts.vector ?? false });
  const [appDb, owner, tenants] = [
    appUrl(ownerDb),
    createPgPool(ownerDb),
    Array.from({ length: opts.tenants ?? 1 }, () => randomUUID()),
  ];
  const app = createPgPool(appDb);
  await owner.q(
    "DROP TRIGGER projects_read_only ON public.projects; DROP FUNCTION public.qm_refuse_project_write(); DROP TABLE public.project_bot_map; DELETE FROM public.qm_schema_migrations WHERE id = 'migrations/0032-migrate-projects-to-bots'",
  );
  for (const tid of tenants) await owner.q("INSERT INTO tenants(id) VALUES ($1)", [tid]);
  const q = (sql: string, p: unknown[] = []) => owner.q(sql, p);
  const migrate = async () => {
    await withPgTransaction(await owner.pool(), (c) => c.query(MIGRATION_0032));
  };
  const t = (tid: string) => {
    const tq = (sql: string, p: unknown[] = []) => q(sql, [tid, ...p]);
    const col = async (sql: string, p: unknown[] = []) => (await tq(sql, p)).map((r) => String(Object.values(r)[0]));
    const tx = async (sql: string) =>
      withPgTransaction(await owner.pool(), async (c) => {
        await c.query("SELECT set_config('qm.tenant_id',$1,true)", [tid]);
        await c.query(sql);
      });
    const kv = (tbl: string, id: string, j: Record<string, unknown>) =>
      tq(
        `INSERT INTO public.${tbl}(tenant_id,id,json) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant_id,id) DO UPDATE SET json=EXCLUDED.json`,
        [id, JSON.stringify(j)],
      );
    const assertSql = async (spec: string) => {
      for (const line of lines(spec)) {
        const [sql, expected = ""] = line.split(" =>");
        const want = expected.trim();
        assert.deepEqual((await col(sql!)).toSorted(), want ? want.split(" | ").toSorted() : [], sql);
      }
    };
    const hashes = async (spec: string) => {
      const out: Record<string, string> = {};
      for (const line of lines(spec)) {
        const [k, tbl, w, e = "row_to_json(r)::text"] = line.split(" | ");
        out[k!] = (
          await col(`SELECT encode(convert_to(${e},'UTF8'),'hex') FROM public.${tbl} r WHERE tenant_id=$1 AND ${w}`)
        )[0]!;
      }
      return out;
    };
    return { tid, q: tq, col, tx, kv, assertSql, hashes };
  };
  const close = async () => {
    await app.close();
    await owner.close();
  };
  const boundLinks = (tid: string, run: () => Promise<void>) =>
    withTenant(tid, async () => {
      const previous = principalLinks();
      const links = createPrincipalLinkService(createPostgresUserStore(appDb), createPostgresAdvisoryLock(app));
      try {
        await links.refresh(true);
        installPrincipalLinks(links);
        await run();
      } finally {
        installPrincipalLinks(previous);
      }
    });
  return { owner, app, ownerDb, appDb, tenants, q, migrate, t, close, boundLinks };
}

type TestEnv = Awaited<ReturnType<typeof mkEnv>>;
type TenantHandle = ReturnType<TestEnv["t"]>;

async function withEnv<T>(run: (h: TestEnv) => Promise<T>, opts?: Parameters<typeof mkEnv>[0]): Promise<T> {
  const h = await mkEnv(opts);
  try {
    return await run(h);
  } finally {
    await h.close();
  }
}

async function assertClean(
  owner: PgPool,
  tid?: string,
  allow: { tables?: Record<string, string[]>; sbRes?: string[] } = {},
) {
  const cols = (await owner.q(
    "SELECT c.table_name,c.column_name,c.data_type FROM information_schema.columns c JOIN information_schema.tables t USING(table_schema,table_name) WHERE c.table_schema='public' AND t.table_type='BASE TABLE' ORDER BY 1,c.ordinal_position",
  )) as Array<{ table_name: string; column_name: string; data_type: string }>;
  assert.ok(cols.some((c) => c.table_name === "projects" && c.column_name === "json"));
  const tTabs = new Set(cols.filter((c) => c.column_name === "tenant_id").map((c) => c.table_name));
  const bad: string[] = [];
  for (const { table_name: tbl, column_name: cn, data_type: dt } of cols) {
    if (HIST_COLS.has(`${tbl}.${cn}`)) continue;
    const [qt, qc, p] = [`public.${qi(tbl)}`, qi(cn), [] as unknown[]];
    const tp = tid && tTabs.has(tbl) ? (p.push(tid), `tenant_id=$${p.length}::uuid AND `) : "";
    let sql: string;
    if (allow.tables?.[tbl] && (cn === "id" || cn === "json")) {
      p.push(allow.tables[tbl]);
      sql = `SELECT left(${qc}::text,120) FROM ${qt} WHERE ${tp}NOT (id=ANY($${p.length}::text[])) AND ${qc}::text LIKE '%web-project-%' LIMIT 2`;
    } else if (tbl === "sandbox_resources" && cn === "json") {
      p.push(allow.sbRes ?? []);
      const ex = `CASE WHEN id=ANY($${p.length}::text[]) THEN (json-'backingScopeId')::text ELSE json::text END`;
      sql = `SELECT left(${ex},120) FROM ${qt} WHERE ${tp}${ex} LIKE '%web-project-%' LIMIT 2`;
    } else if (tbl === "sessions" && cn === "spawn_meta") {
      sql = `WITH RECURSIVE tr AS (SELECT tenant_id,id,parent_session_id,scope_id,thread_ref,id AS oid FROM public.sessions WHERE ${tp}${qc}::text LIKE '%web-project-%' UNION ALL SELECT p.tenant_id,p.id,p.parent_session_id,p.scope_id,p.thread_ref,tr.oid FROM tr JOIN public.sessions p ON p.tenant_id=tr.tenant_id AND p.id=tr.parent_session_id AND p.scope_id LIKE 'group:web-project-%'), rt AS (SELECT DISTINCT ON (tenant_id,oid) tenant_id,oid,thread_ref AS rr FROM tr ORDER BY 1,2,(parent_session_id IS NOT NULL) ASC) SELECT left(s.${qc}::text,120) FROM public.sessions s JOIN rt ON rt.tenant_id=s.tenant_id AND rt.oid=s.id WHERE rt.rr LIKE 'web:%' LIMIT 2`;
    } else {
      let ex = "";
      if (tbl === "runs" && cn === "request") ex = "status NOT IN ('done','failed') AND ";
      else if (tbl === "deliveries" && (cn === "destination" || cn === "provenance"))
        ex = "delivered_at IS NULL AND expired_at IS NULL AND failed_reason IS NULL AND ";
      else if (tbl === "file_uploads" && cn === "data") ex = "state IN ('pending','completing') AND ";
      const pr =
        dt === "bytea" ? `position(convert_to('web-project-','UTF8') IN ${qc})>0` : `${qc}::text LIKE '%web-project-%'`;
      sql = `SELECT left(${dt === "bytea" ? `encode(${qc},'hex')` : `${qc}::text`},120) FROM ${qt} WHERE ${tp}${ex}${pr} LIMIT 2`;
    }
    for (const r of await owner.q(sql, p)) bad.push(`${tbl}.${cn}=${String(Object.values(r)[0])}`);
  }
  assert.deepEqual(bad, []);
}

describe("0032-migrate-projects-to-bots", () => {
  it("preserves project assets, conversation policies, participants and immutable records", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      const [pid, old, pCh] = ["proj-plain", ps("proj-plain"), "web-project-proj-plain"];
      const [rRef, cRef, sRef, nRef, hcRef] = [
        `web:${A}:r1`,
        `web:${A}:c1`,
        "agent:main:subagent:sub1",
        `web:${A}:n1`,
        "cron:ch:f1",
      ];
      const [aUid, cUid, skSig, connSec] = [
        foundingUserId(A),
        foundingUserId(C),
        sig("board-metrics", ["files"]),
        encryptSecret("synthetic-oauth-secret", CONN_KEY),
      ];
      const wDest = `{"type":"web","target":"${rRef}","audienceScopeId":"${old}","project":{"id":"${pid}","name":"Q1 Board Prep"}}`;
      const pReq = (actor: string, ref: string) =>
        `{"surface":"web","actor":{"externalId":"${actor}"},"conversation":{"kind":"group","channelRef":"${pCh}","threadRef":"${ref}"},"text":"go","scopeVersion":"1"}`;

      await t.tx(`
        ${userSql([[B, ["U01BOBLINK"]], [C], [SPK], ["deact@acme.test"], [EXT], [MATE, ["U01TEAM"]], [EXPM]])}
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES
          ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','U01CASE99','u','u01case99','internal',false),
          ('acme','${SPK}','s','${SPK}','internal',false),('acme','receipt@acme.test','r','receipt@acme.test','internal',false),
          ('acme','overheard@acme.test','o','overheard@acme.test','internal',false),('acme','${EXT}','g','${EXT}','external',false);
        INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES ('proj-collide','Existing','','Keep','${cUid}',now(),now());
        INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) VALUES ('proj-collide',1,'Existing','','Keep','${cUid}',now());
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('proj-collide','${personalScope(C)}','owner','${cUid}',now(),false);
        INSERT INTO public.projects(id,json) VALUES
          ('${pid}','${projJ(pid, "  Alice@Acme.Test  ", ["  Alice@Acme.Test  ", "U01BOBLINK", " U01CASE99 ", "deact@acme.test", EXT, MATE, EXPM], { name: "Q1 Board Prep", icon: { kind: "emoji", value: "📊", bg: "indigo" } })}'),
          ('proj-blank','${projJ("proj-blank", B, [B], { name: "   " })}'),('proj-empty','${projJ("proj-empty", B, [B], { name: "Fresh Space" })}'),
          ('proj-mate-empty','${projJ("proj-mate-empty", MATE, [MATE], { name: "Teammate Space" })}'),('proj-expm-empty','${projJ("proj-expm-empty", EXPM, [EXPM], { name: "Expired Mate" })}'),
          ('proj-guest-empty','${projJ("proj-guest-empty", EXT, [EXT], { name: "Guest Space" })}'),('proj-collide','${projJ("proj-collide", B, [B])}');
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,parent_session_id,persona_id,fire_and_forget,spawn_meta,surface) VALUES
          ('s-root','group','${old}','${rRef}',${PAST},NULL,NULL,true,'{"conversation":{"kind":"group","channelRef":"${pCh}","threadRef":"${rRef}"},"botActor":false}','web'),
          ('s-child','group','${old}','${cRef}',${PAST},'s-root',NULL,true,'{"conversation":{"kind":"group","channelRef":"${pCh}","threadRef":"${cRef}"}}','web'),
          ('s-sub','group','${old}','${sRef}',${PAST},'s-root',NULL,true,'{"conversation":{"kind":"group","channelRef":"${pCh}","threadRef":"${sRef}"},"botActor":true}','web'),
          ('s-out','dm','${personalScope(A)}','web:${A}:out1',${PAST},NULL,NULL,false,NULL,'web'),
          ('s-nested','group','${old}','${nRef}',${PAST},'s-out',NULL,true,'{"conversation":{"kind":"group","channelRef":"${pCh}","threadRef":"${nRef}"}}','web'),
          ('s-hc','group','${old}','${hcRef}',${PAST},NULL,NULL,false,NULL,'cron'),('s-gen','channel','channel:C_GEN','slack:C_GEN:1765.001',${PAST},NULL,NULL,false,NULL,'slack');
        INSERT INTO public.participants(session_id,principal_id) VALUES ('s-root','U01BOBLINK'),('s-root','deact@acme.test'),('s-root','${EXT}'),('s-root','${MATE}'),('s-root','${EXPM}'),('s-root','${SPK}');
        INSERT INTO public.items(session_id,seq,kind,author,text,hidden,body,created_at) VALUES
          ('s-root',1,'UserMessage','${SPK}','Spoke.',false,'{"text":"Spoke.","speakerId":"${SPK}"}',now()),('s-root',2,'UserMessage','deact@acme.test','Former.',false,'{"text":"Former.","speakerId":"deact@acme.test"}',now()),
          ('s-root',3,'UserMessage','receipt@acme.test','Receipt',false,'{"text":"Receipt"}',now()),('s-root',4,'UserMessage','overheard@acme.test','Ambient',false,'{"text":"Ambient","speakerId":"overheard@acme.test","overheard":true}',now()),
          ('s-root',5,'UserMessage','${C}','Before removal',false,'{"text":"Before removal","speakerId":"${C}"}',now());
        INSERT INTO public.runs(id,session_id,status,request,result,lease_token,lease_expires_at,worker_id,created_at,started_at,finished_at) VALUES
          ('r-pend','${rRef}','pending','${pReq(A, rRef)}',NULL,NULL,NULL,NULL,${PAST},NULL,NULL),('r-run','${cRef}','running','${pReq(B, cRef)}',NULL,'l1',${FUT},'w1',${PAST},${PAST},NULL),
          ('r-done','${rRef}','done','${pReq(A, rRef)}','{"status":"ok","sessionId":"s-root","reply":"Done."}',NULL,NULL,NULL,${PAST},${PAST},${PAST});
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,author,created_at,updated_at) VALUES
          ('${old}','ARR $12M','ordinary',ARRAY['${old}','channel:C_GEN'],false,'system:${old}',${PAST},${PAST}),('channel:C_GEN','Ref metric','ordinary',ARRAY['channel:C_GEN','${old}'],false,'${B}',${PAST},${PAST});
        INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
          ('f-deck','${old}','/deck.pdf','deck.pdf','text/plain',32,'inbound','system:${old}','${old}',${PAST},${PAST}),('f-col','${ps("proj-collide")}','/c.txt','c.txt','text/plain',32,'inbound','${B}','${ps("proj-collide")}',${PAST},${PAST});
        INSERT INTO public.file_uploads(id,actor_id,state,size_bytes,expires_at,data) VALUES
          ('up-act','${A}','pending',512,${FUT},'{"id":"up-act","actorId":"${A}","scopeId":"${old}","name":"a.csv"}'),('up-done','${A}','complete',256,${FUT},'{"id":"up-done","actorId":"${A}","scopeId":"${old}","name":"b.csv"}');
        INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by) VALUES ('${old}','/deck.pdf','${personalScope(C)}','read','system:${old}'),('${personalScope(C)}','/carol.md','${old}','read','${C}'),('${old}','/self.md','${old}','read','${A}');
        INSERT INTO public.admin_grants(principal_id,scope_id,role,granted_by,created_at) VALUES ('${B}','${old}','developer','${A}',${PAST});
        INSERT INTO public.teams(team_id,name,created_by,created_at) VALUES ('t-b','Board','${A}',${PAST});
        INSERT INTO public.team_rooms(team_id,scope_id) VALUES ('t-b','${old}');
        INSERT INTO public.environments(id,org_id,name,owner_actor_id,created_at,updated_at) VALUES ('env-1','acme','Env','${A}',${PAST},${PAST});
        INSERT INTO public.environment_attachments(scope_id,environment_id,attached_by,attached_at) VALUES ('${old}','env-1','${A}',${PAST});
        INSERT INTO public.process_sessions(process_id,scope_id,kind,command,started_at,expires_at,status,session_ref) VALUES ('p-web','${old}','bash','npm t',${PAST},${FUT},'running','${rRef}'),('p-orph','${old}','bash','make',${PAST},${FUT},'running',NULL);
        INSERT INTO public.deliveries(id,idempotency_key,destination,text,created_at,delivered_at,provenance) VALUES
          ('d-pend','dk1','${wDest}','P',${PAST},NULL,'{"trigger":"cron","surface":"cron","fireKey":"fk1","sourceThreadRef":"${rRef}","sourceScopeId":"${old}"}'),('d-done','dk2','${wDest}','D',${PAST},${PAST},'{"trigger":"cron","surface":"cron","fireKey":"fk1","sourceThreadRef":"${rRef}","sourceScopeId":"${old}"}');
        ${grantSql("cred-p", "grant-p", A, old, "stripe")}
        INSERT INTO public.deactivated_principals(id,json) VALUES ('deact@acme.test','{"principalId":"deact@acme.test","source":"admin","at":${PAST}}');
        INSERT INTO public.deactivated_principals(id,json) VALUES ('U01TEAM','{"principalId":"U01TEAM","source":"directory-sync","at":${PAST}}');
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
          ('channel:C_HOME','Retained note','ordinary',ARRAY['channel:C_OTHER','${ps("proj-expm-empty")}'],false,${PAST},${PAST});
        INSERT INTO public.external_members(id,json) VALUES
          ('${EXT}','{"email":"${EXT}","role":"member","expiresAt":${FUT},"invitedBy":"${A}","createdAt":${PAST},"updatedAt":${PAST}}'),
          ('${MATE}','{"email":"${MATE}","role":"member","kind":"teammate","expiresAt":null,"invitedBy":"${A}","createdAt":${PAST},"updatedAt":${PAST}}'),
          ('${EXPM}','{"email":"${EXPM}","role":"member","kind":"teammate","expiresAt":${PAST},"invitedBy":"${A}","createdAt":${PAST},"updatedAt":${PAST}}');
        INSERT INTO public.soul_configs(id,json) VALUES ('${old}','{"scopeId":"${old}","content":"Keep metrics concise.","version":2}');
        INSERT INTO public.soul_history(id,json) VALUES ('${old}:v1','{"scopeId":"${old}","content":"Old","version":1,"updatedAt":${PAST}}');
        INSERT INTO public.approvals(id,json) VALUES
          ('appr-c','{"sessionId":"s-root","command":"rm -rf /tmp/x","createdAt":${PAST},"reason":"d","screenedOutput":{"tool":"bash","text":"o","sourceScopeId":"${old}"},"request":${pReq(A, rRef)}}'),
          ('appr-g','{"sessionId":"s-gen","command":"screen","createdAt":${PAST},"reason":"q","kind":"input","screenedOutput":{"tool":"read","text":"x","sourceScopeId":"${old}"},"request":{"surface":"slack","actor":{"externalId":"${B}"},"conversation":{"kind":"channel","channelRef":"C_GEN","threadRef":"slack:C_GEN:1765.001"},"text":"r"}}');
        INSERT INTO public.skills(id,json) VALUES ('sk-1','${skJ("sk-1", old, "board-metrics", skSig, `system:${old}`, ["files"])}');
        INSERT INTO public.skill_packs(id,json) VALUES ('pk-1','{"id":"pk-1","kind":"git","url":"https://git.acme.test/p.git","ref":"main","syncMode":"manual","trustTier":"reviewed","targetScopeId":"${old}","subset":"all","createdBy":"${A}","createdAt":${PAST}}');
        INSERT INTO public.deployments(id,json) VALUES
          ('dep-own','{"id":"dep-own","ownerScopeId":"${old}","createdBy":"${A}","createdInScope":"${old}","name":"dep-own","currentVersion":1,"status":"running","endpoint":null,"versions":[],"defaultAudience":{"sourceScopeId":"${old}","granteeScopeIds":["${personalScope(C)}"],"snapshotAt":${NOW}}}'),
          ('dep-in','{"id":"dep-in","ownerScopeId":"${personalScope(C)}","createdBy":"${C}","createdInScope":"${personalScope(C)}","name":"dep-in","currentVersion":1,"status":"running","endpoint":null,"versions":[],"defaultAudience":{"sourceScopeId":"${personalScope(C)}","granteeScopeIds":["${old}"],"snapshotAt":${NOW}}}');
        INSERT INTO public.keychain_asks(id,json) VALUES ('ask-1','{"id":"ask-1","credentialId":"cred-p","ownerId":"${A}","requesterId":"${B}","requesterScopeId":"${old}","requesterDestination":${wDest},"purpose":"inv","status":"pending","createdAt":${PAST},"expiresAt":${FUT}}');
        INSERT INTO public.secret_drops(id,json) VALUES ('drop-proj','{"ownerId":"${A}","service":"analytics","purpose":"tok","requestedBy":"${B}","audienceScopeId":"${old}","destination":${wDest},"createdAt":${PAST}}'),('drop-keep','{"ownerId":"${A}","service":"metrics","purpose":"tok","requestedBy":"${B}","audienceScopeId":"channel:C_GEN","createdAt":${PAST}}');
        INSERT INTO public.sandbox_resources(id,json) VALUES ('legacy-e2b-1','${js(sb("legacy-e2b-1", "e2b", old, true))}');
        INSERT INTO public.e2b_sandbox_bodies(id,json) VALUES ('${old}','{"sandboxId":"e2b-live-01","lastActivityMs":${PAST}}');
        INSERT INTO public.sandbox_routing(id,json) VALUES ('${old}','{"backend":"e2b"}');
        INSERT INTO public.sandbox_defaults(id,json) VALUES ('${old}','{"sandboxId":"legacy-e2b-1"}');
        INSERT INTO public.memory_registry(id,json) VALUES ('org','{"schema":3,"brains":[],"bindings":[{"id":"b1","brain":"main","scope":"${old}","sourceId":"b","capture":"off","recall":false,"failOpen":true,"label":"B","updatedAt":${PAST},"updatedBy":"${A}"}]}');
        INSERT INTO public.memory_tidy_profiles(id,json) VALUES ('${old}','{"cronId":"cron-tidy-plain"}');
        INSERT INTO public.feature_flags(id,json) VALUES ('custom_flag','{"featureName":"custom_flag","enabledScopes":["${old}","channel:C_GEN"],"updatedAt":${PAST},"updatedBy":"${A}"}');
        INSERT INTO public.base_model_configs(id,json) VALUES ('${old}','{"scopeId":"${old}","modelId":"synthetic/model-pro"}');
        INSERT INTO public.connector_clients(id,json) VALUES ('${old}|google','{"scopeId":"${old}","provider":"google","clientId":"cid-b","secretEnc":"${connSec}","enabled":true,"updatedAt":${PAST}}');
        INSERT INTO public.command_policies(id,json) VALUES ('${old}','{"scopeId":"${old}","policy":{"mode":"allowlist","rules":[{"pattern":"git status","decision":"allow"}]}}');
        INSERT INTO public.security_postures(id,json) VALUES ('${old}','{"scopeId":"${old}","posture":"strict"}');
        INSERT INTO public.sharing_postures(id,json) VALUES ('org:acme','{"scopeId":"org:acme","posture":"open"}'),('${personalScope(A)}','{"scopeId":"${personalScope(A)}","posture":"open"}'),('${old}','{"scopeId":"${old}","posture":"isolated"}');
        INSERT INTO public.approval_grant_modes(id,json) VALUES ('${old}','{"scopeId":"${old}","modes":{"session":false,"always":false}}');
        INSERT INTO public.egress_policies(id,json) VALUES ('${old}','{"scopeId":"${old}","policy":{"allowedHosts":["api.acme.test"],"denyAll":true,"denyPrivateNetworks":true}}');
        INSERT INTO public.session_llm_requests(id,session_id,turn_seq,step,model,scope_label,truncated,created_at,usage_json,transport_json,prompt_hash) VALUES ('llm-1','s-root',1,0,'synthetic/model-pro','${old}',false,${PAST},'{"input":420}','{"provider":"s"}','h1');
        INSERT INTO public.credential_usage(ts,slug,host,status,upstream_status,scope_label,principal_id) VALUES (${PAST},'stripe','payments.acme.test','ok',200,'${old}','${A}');
        INSERT INTO public.egress_events(ts,source,host,allowed,scope_label,port,verdict,principal_id) VALUES (${PAST},'sandbox','api.acme.test',true,'${old}',443,'allow','${A}');
        INSERT INTO public.error_events(ts,scope_label,category,code,message,session_id) VALUES (${PAST},'${old}','tool','timeout','hist','s-root');
        INSERT INTO public.audit_log(at,principal_id,action,resource,scope_label,status,detail) VALUES (${PAST},'${A}','project.created','${pid}','${old}','ok','hist');
        INSERT INTO public.cron_fires(cron_id,fire_key,thread_ref,session_id,fired_at,status,note) VALUES ('c-hist','fk-h1','${hcRef}','s-hc',${PAST},'ok','hist');
      `);
      const aclV0 = Number((await t.col("SELECT v FROM public.acl_grants_version WHERE tenant_id=$1"))[0]);
      const byteSpec = `
        backing | sandbox_resources | id='legacy-e2b-1' | json->>'backingScopeId'
        e2b | e2b_sandbox_bodies | id='${old}' | id||':'||json::text
        route | sandbox_routing | id='${old}' | id||':'||json::text
        llm | session_llm_requests | id='llm-1'
        cu | credential_usage | slug='stripe'
        eg | egress_events | host='api.acme.test'
        er | error_events | code='timeout'
        al | audit_log | action='project.created'
        cf | cron_fires | fire_key='fk-h1'
        rd | runs | id='r-done'
        dd | deliveries | id='d-done'
      `;
      const before = await t.hashes(byteSpec);
      await assert.rejects(h.migrate(), {
        message: `Reconcile owners with a live web invitation and a guest or bot directory identity before migrating tenant ${t.tid} projects proj-guest-empty`,
      });
      await t.q(
        "UPDATE public.external_members SET json=jsonb_set(json,'{expiresAt}',to_jsonb($3::bigint)) WHERE tenant_id=$1 AND id=$2",
        [EXT, PAST],
      );
      await t.kv("sharing_postures", `group:${rRef}`, { scopeId: `group:${rRef}`, posture: "open" });
      await assert.rejects(h.migrate(), (e: Error) =>
        [t.tid, `group:${rRef}`, "sharing_postures"].every((s) => e.message.includes(s)),
      );
      await t.assertSql(
        `SELECT id FROM public.projects WHERE tenant_id=$1 AND id='${pid}' => ${pid}
SELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true`,
      );
      await t.q("DELETE FROM public.sharing_postures WHERE tenant_id=$1 AND id=$2", [`group:${rRef}`]);
      await h.migrate();

      const policyAsserts = [
        "command_policies",
        "security_postures",
        "sharing_postures",
        "approval_grant_modes",
        "egress_policies",
      ]
        .map(
          (tbl) =>
            `SELECT id||'='||(json->>'scopeId') FROM public.${tbl} WHERE tenant_id=$1 AND id IN ('${old}','group:${rRef}','group:${nRef}','persona:${pid}') => group:${nRef}=group:${nRef} | group:${rRef}=group:${rRef} | persona:${pid}=persona:${pid}`,
        )
        .join("\n");
      await t.assertSql(`
        SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 0
        SELECT primary_alias||'='||id::text FROM public.users WHERE tenant_id=$1 AND primary_alias IN ('${A}','U01CASE99') => U01CASE99=${foundingUserId("U01CASE99")} | ${A}=${aUid}
        SELECT alias_id||':'||evidence FROM public.user_links WHERE tenant_id=$1 AND alias_id IN ('${A}','U01CASE99') => U01CASE99:primary | ${A}:primary
        SELECT name||'#'||description||'#'||instructions||'#'||(icon->>'value')||'#'||created_by::text FROM public.personas WHERE tenant_id=$1 AND id='${pid}' => Q1 Board Prep##Keep metrics concise.#📊#${aUid}
        SELECT version||':'||edited_by::text FROM public.persona_versions WHERE tenant_id=$1 AND persona_id='${pid}' => 1:${aUid}
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='${pid}' => ${personalScope("U01CASE99")}:write:0 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0 | ${personalScope(MATE)}:write:0
        SELECT id||'='||name FROM public.personas WHERE tenant_id=$1 AND id IN ('proj-blank','proj-empty','proj-mate-empty','proj-expm-empty','proj-guest-empty') => proj-blank=Untitled project | proj-empty=Fresh Space | proj-mate-empty=Teammate Space
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='proj-mate-empty' => ${personalScope(MATE)}:owner:0
        SELECT array_to_string(sources,',')||':'||source_unknown::int FROM public.memory_facts WHERE tenant_id=$1 AND text='Retained note' => channel:C_OTHER:1
        SELECT instructions FROM public.personas WHERE tenant_id=$1 AND id='proj-collide' => Keep
        SELECT (owner_scope_id LIKE 'persona:%' AND owner_scope_id <> 'persona:proj-collide')::int FROM public.file_artifacts WHERE tenant_id=$1 AND id='f-col' => 1
        SELECT id||':'||type||':'||fire_and_forget::int||':'||scope_id||':'||persona_id||':'||(spawn_meta::jsonb->'conversation'->>'kind')||':'||(spawn_meta::jsonb->'conversation'->>'channelRef')||':'||coalesce(spawn_meta::jsonb->>'botActor','') FROM public.sessions WHERE tenant_id=$1 AND id IN ('s-root','s-child','s-sub') => s-child:group:0:group:${rRef}:${pid}:group:${rRef}: | s-root:group:0:group:${rRef}:${pid}:group:${rRef}:false | s-sub:group:0:group:${rRef}:${pid}:group:${rRef}:true
        SELECT id||':'||scope_id||':'||coalesce(persona_id,'') FROM public.sessions WHERE tenant_id=$1 AND id IN ('s-nested','s-hc') => s-hc:group:${hcRef}:${pid} | s-nested:group:${nRef}:${pid}
        SELECT principal_id FROM public.participants WHERE tenant_id=$1 AND session_id='s-root' => U01CASE99 | ${A} | ${B} | ${MATE} | ${SPK}
        SELECT author FROM public.items WHERE tenant_id=$1 AND session_id='s-root' AND seq=5 => ${C}
        SELECT id||':'||status||':'||(finished_at IS NOT NULL)::int||':'||(lease_token IS NULL)::int||':'||(result::jsonb->>'status')||':'||(length(coalesce(result::jsonb->>'reason',''))>0)::int FROM public.runs WHERE tenant_id=$1 AND id IN ('r-pend','r-run') => r-pend:failed:1:1:failed:1 | r-run:failed:1:1:failed:1
        SELECT id||'='||(json->'screenedOutput'->>'sourceScopeId') FROM public.approvals WHERE tenant_id=$1 =>
        SELECT scope_id||'#'||array_to_string(sources,',')||'#'||coalesce(author,'') FROM public.memory_facts WHERE tenant_id=$1 => channel:C_GEN#channel:C_GEN,persona:${pid}#${B} | persona:${pid}#persona:${pid},channel:C_GEN#system:persona:${pid} | channel:C_HOME#channel:C_OTHER#
        SELECT id||'='||(data->>'scopeId') FROM public.file_uploads WHERE tenant_id=$1 => up-act=persona:${pid} | up-done=${old}
        SELECT owner_scope_id||'#'||path||'#'||grantee_scope_id||'#'||granted_by FROM public.acl_grants WHERE tenant_id=$1 => persona:${pid}#/deck.pdf#${personalScope(C)}#system:persona:${pid} | ${personalScope(C)}#/carol.md#${personalScope("U01CASE99")}#${C} | ${personalScope(C)}#/carol.md#${personalScope(A)}#${C} | ${personalScope(C)}#/carol.md#${personalScope(B)}#${C} | ${personalScope(C)}#/carol.md#${personalScope(MATE)}#${C}
        SELECT (v > ${aclV0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1
        SELECT count(*) FROM public.admin_grants WHERE tenant_id=$1 AND scope_id='${old}' => 0
        SELECT process_id||'='||scope_id FROM public.process_sessions WHERE tenant_id=$1 => p-orph=persona:${pid} | p-web=group:${rRef}
        SELECT coalesce(destination->>'project','')||'#'||(destination->>'audienceScopeId')||'#'||(provenance->>'sourceScopeId') FROM public.deliveries WHERE tenant_id=$1 AND id='d-pend' => #group:${rRef}#group:${rRef}
        SELECT (json->>'scopeId')||'#'||(json->>'createdBy')||'#'||(json->>'signature') FROM public.skills WHERE tenant_id=$1 AND id='sk-1' => persona:${pid}#system:persona:${pid}#${skSig}
        SELECT jsonb_array_elements_text(json->'defaultAudience'->'granteeScopeIds') FROM public.deployments WHERE tenant_id=$1 AND id='dep-in' => ${personalScope("U01CASE99")} | ${personalScope(A)} | ${personalScope(B)} | ${personalScope(MATE)}
        SELECT id FROM public.secret_drops WHERE tenant_id=$1 => drop-keep
        SELECT json->>'audienceScopeId' FROM public.keychain_grants WHERE tenant_id=$1 AND id='grant-p' => persona:${pid}
        SELECT (count(*) >= 1)::int FROM public.audit_log WHERE tenant_id=$1 AND action LIKE 'project.migration.%' AND (action LIKE '%secret_drop%' OR detail LIKE '%secret_drop%' OR detail LIKE '%secretDrops%' OR detail LIKE '%expired%') => 1
        SELECT json->'bindings'->0->>'scope' FROM public.memory_registry WHERE tenant_id=$1 AND id='org' => persona:${pid}
        SELECT json->>'ownerScopeId' FROM public.sandbox_resources WHERE tenant_id=$1 AND id='legacy-e2b-1' => persona:${pid}
        SELECT json->>'sandboxId' FROM public.sandbox_defaults WHERE tenant_id=$1 AND id='persona:${pid}' => legacy-e2b-1
        SELECT id||'='||(json->>'secretEnc') FROM public.connector_clients WHERE tenant_id=$1 => persona:${pid}|google=${connSec}
        SELECT id||'='||(json->>'posture') FROM public.sharing_postures WHERE tenant_id=$1 => group:${nRef}=isolated | group:${rRef}=isolated | org:acme=open | persona:${pid}=isolated | ${personalScope(A)}=open
        SELECT count(*) FROM public.durable_map_versions WHERE tenant_id=$1 AND v>=1 AND tbl IN ('projects','skills','secret_drops','sandbox_resources','sandbox_defaults','connector_clients','soul_configs','command_policies','security_postures','sharing_postures','approval_grant_modes','egress_policies') => 12
        ${policyAsserts}
      `);
      assert.deepEqual(await t.hashes(byteSpec), before);
      await h.boundLinks(t.tid, async () => {
        const sessions = createPostgresSessionStore(h.appDb);
        const bots = createPersonaService({
          store: createPostgresPersonaStore(h.appDb),
          sessions,
          orgScope: "org:acme",
          isActive: () => true,
          memberOf: async () => [],
        });
        const listed = await bots.list("U01BOBLINK");
        assert.ok(listed.status === "ok" && listed.value.some((bot) => bot.id === pid && bot.role === "write"));
        const detail = await bots.detail(A, pid);
        assert.ok(detail.status === "ok" && detail.value.role === "owner");
        assert.equal((await sessions.getForParticipant("s-root", "U01BOBLINK"))?.scopeId, `group:${rRef}`);
        assert.equal(await sessions.getForParticipant("s-root", EXT), null);
      });
      await assertClean(h.owner, t.tid, {
        tables: { e2b_sandbox_bodies: [old], sandbox_routing: [old] },
        sbRes: ["legacy-e2b-1"],
      });
    } finally {
      await h.close();
    }
  });

  it("fences old writers and records a tenant-isolated lookup on cutover", async () => {
    await withEnv(
      async (h) => {
        const fixtures = h.tenants.map((id, index) => ({ t: h.t(id), id: `p-${index}` }));
        for (const { t, id } of fixtures) {
          await t.tx(`INSERT INTO public.projects(id,json) VALUES ('${id}','${projJ(id, A, [A])}')`);
        }
        await migrateDatabase(h.ownerDb);
        await migrateDatabase(h.ownerDb);
        for (const [index, { t, id }] of fixtures.entries()) {
          await withTenant(t.tid, async () => {
            assert.deepEqual(await h.app.q("SELECT project_id, bot_id, action FROM project_bot_map"), [
              { project_id: id, bot_id: id, action: "create" },
            ]);
            await assert.rejects(
              h.app.q(
                "INSERT INTO project_bot_map(tenant_id,project_id,bot_id,action) VALUES ($1,'forged','forged','create')",
                [fixtures[1 - index]!.t.tid],
              ),
              /row-level security/,
            );
            for (const mutation of [
              "INSERT INTO projects(id,json) VALUES ('late','{}')",
              "UPDATE projects SET json='{}'",
              "DELETE FROM projects",
              "TRUNCATE projects",
            ]) {
              await assert.rejects(h.app.q(mutation), { code: "55000" });
            }
          });
          await t.assertSql("SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 0");
        }
        await assert.rejects(
          h.q("INSERT INTO public.projects(tenant_id,id,json) VALUES ($1,'owner-late','{}')", [fixtures[0]!.t.tid]),
          { code: "55000" },
        );
      },
      { tenants: 2 },
    );
  });

  it("merges only compatible bot audiences and keeps linked channels unpinned", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      const [aU, cU, dSig] = [foundingUserId(A), foundingUserId(C), sig("deploy-check")];
      const [m2a, d1, ew, iw, sep, tf, sl] = [
        "p-2a-m",
        "p-2a-d1",
        "p-2a-ew",
        "p-2a-iw",
        "p-2a-sep",
        "p-2a-tf",
        "p-slack",
      ].map(ps) as [ScopeId, ScopeId, ScopeId, ScopeId, ScopeId, ScopeId, ScopeId];
      const ch = (id: string) => ({
        slackChannel: { channelId: id, channelName: id.toLowerCase(), linkedBy: A, linkedAt: PAST },
      });

      await t.tx(`
        ${userSql([[A, ["U01ALICE"]], [B], [C], [D], ["outsider@acme.test"]])}
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES
          ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','${C}','c','${C}','internal',false),
          ('acme','${D}','d','${D}','internal',false),('acme','outsider@acme.test','o','outsider@acme.test','internal',false),
          ('acme','passive@acme.test','p','passive@acme.test','internal',false),('acme','${SPK}','s','${SPK}','internal',false),('acme','${EXT}','g','${EXT}','external',false);
        INSERT INTO public.external_members(id,json) VALUES ('${EXT}','{"email":"${EXT}","role":"member","expiresAt":${FUT},"invitedBy":"${A}","createdAt":${PAST},"updatedAt":${PAST}}');
        INSERT INTO public.teams(team_id,name,created_by,created_at) VALUES ('t-out','Out','${A}',${PAST}),('t-ab','AB','${A}',${PAST});
        INSERT INTO public.team_members(team_id,principal_id,role,added_by,added_at) VALUES ('t-out','outsider@acme.test','member','${A}',${PAST}),('t-ab','${A}','member','${A}',${PAST}),('t-ab','${B}','member','${A}',${PAST});
        INSERT INTO public.environments(id,org_id,name,owner_actor_id,created_at,updated_at) VALUES ('env-b','acme','B','${A}',${PAST},${PAST}),('env-p','acme','P','${A}',${PAST},${PAST});
        INSERT INTO public.environment_attachments(scope_id,environment_id,attached_by,attached_at) VALUES ('persona:bot-2a-m','env-b','${A}',${PAST}),('${m2a}','env-p','${A}',${PAST});
        INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES
          ('bot-2a-m','bot-2a-m','','Existing.','${aU}',now(),now()),('bot-2a-d1','bot-2a-d1','','','${aU}',now(),now()),('bot-a-wide','bot-a-wide','','','${aU}',now(),now()),
          ('bot-c-wide','bot-c-wide','','','${cU}',now(),now()),('bot-c-x','bot-c-x','','','${cU}',now(),now()),('bot-t-wide','bot-t-wide','','','${aU}',now(),now()),
          ('bot-2b-ok','bot-2b-ok','','','${aU}',now(),now()),('bot-jc1','bot-jc1','','','${aU}',now(),now()),('bot-jd1','bot-jd1','','','${aU}',now(),now());
        INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) SELECT id,1,name,description,instructions,created_by,created_at FROM public.personas WHERE tenant_id=public.qm_bound_tenant();
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES
          ('bot-2a-m','${personalScope(A)}','owner','${aU}',now(),false),('bot-2a-m','${personalScope(B)}','write','${aU}',now(),false),('bot-2a-m','${m2a}','read','${aU}',now(),true),
          ('bot-2a-d1','${personalScope(A)}','owner','${aU}',now(),false),('bot-2a-d1','team:t-ab','read','${aU}',now(),false),('bot-2a-d1','${d1}','read','${aU}',now(),true),
          ('bot-a-wide','${personalScope(A)}','owner','${aU}',now(),false),('bot-a-wide','org:acme','read','${aU}',now(),false),('bot-a-wide','${ew}','read','${aU}',now(),true),('bot-a-wide','${iw}','read','${aU}',now(),true),
          ('bot-c-wide','${personalScope(C)}','owner','${cU}',now(),false),('bot-c-wide','org:acme','read','${cU}',now(),false),('bot-c-wide','${sep}','read','${cU}',now(),true),
          ('bot-c-x','${personalScope(C)}','owner','${cU}',now(),false),('bot-c-x','${sep}','read','${cU}',now(),false),('bot-t-wide','${personalScope(A)}','owner','${aU}',now(),false),('bot-t-wide','team:t-out','read','${aU}',now(),false),('bot-t-wide','${tf}','read','${aU}',now(),true),
          ('bot-2b-ok','${personalScope(A)}','owner','${aU}',now(),false),('bot-2b-ok','channel:C_2B_OK','read','${aU}',now(),true),('bot-jc1','${personalScope(A)}','owner','${aU}',now(),false),('bot-jc1','channel:C_JOINT','read','${aU}',now(),true),
          ('bot-jd1','${personalScope(A)}','owner','${aU}',now(),false),('bot-jd1','channel:C_JD1','read','${aU}',now(),true);
        INSERT INTO public.projects(id,json) VALUES
          ('p-2a-m','${projJ("p-2a-m", A, [A, B], { icon: { kind: "emoji", value: "🚨", bg: "coral" } })}'),('p-2a-d1','${projJ("p-2a-d1", A, [A, B])}'),('p-2a-ew','${projJ("p-2a-ew", A, [A])}'),
          ('p-2a-iw','${projJ("p-2a-iw", A, [A, B])}'),('p-2a-sep','${projJ("p-2a-sep", A, [A, B])}'),('p-2a-tf','${projJ("p-2a-tf", A, [A, B])}'),('p-2b-ok','${projJ("p-2b-ok", A, [A, B], ch("C_2B_OK"))}'),
          ('p-ja','${projJ("p-ja", A, [A, B], ch("C_JOINT"))}'),('p-jb','${projJ("p-jb", A, [A, C], ch("C_JOINT"))}'),('p-d1-a','${projJ("p-d1-a", A, [A, B], ch("C_JD1"))}'),
          ('p-d1-b','${projJ("p-d1-b", A, [A, B], ch("C_JD1"))}'),('p-slack','${projJ("p-slack", A, [A, B], { ...ch("C_LAUNCH"), channelMemberIds: [A, "passive@acme.test", SPK, EXT] })}');
        ${grantSql("c-al", "g-al", "U01ALICE", "persona:bot-2a-m", "pagerduty")} ${grantSql("c-db", "g-db", D, "persona:bot-2a-d1", "github", A)} ${grantSql("c-dc", "g-dc", D, ps("p-d1-a"), "linear")}
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
          ('persona:bot-2a-m','Dup fact','legacy-value',ARRAY['persona:bot-2a-m'],false,${PAST},${PAST}),('${m2a}','Dup fact','ordinary',ARRAY['${m2a}','channel:C_OPS'],true,${PAST},${PAST}),
          ('persona:bot-2a-m','Second duplicate','ordinary',ARRAY['persona:bot-2a-m'],false,${PAST},${PAST}),('${m2a}','Second duplicate','source_unknown',ARRAY['${m2a}'],true,${PAST},${PAST}),
          ('persona:bot-2a-m','Restricted duplicate','unknown',ARRAY['persona:bot-2a-m'],true,${PAST},${PAST}),('${m2a}','Restricted duplicate','restricted',ARRAY['${m2a}'],false,${PAST},${PAST}),
          ('${m2a}','Unique fact','ordinary',ARRAY['${m2a}'],false,${PAST},${PAST}),('${tf}','Team secret','ordinary',ARRAY['${tf}'],false,${PAST},${PAST}),('${ps("p-ja")}','Bob secret','ordinary',ARRAY['${ps("p-ja")}'],false,${PAST},${PAST}),
          ('${ps("p-jb")}','Carol secret','ordinary',ARRAY['${ps("p-jb")}'],false,${PAST},${PAST}),('${ps("p-d1-b")}','Cand two','ordinary',ARRAY['${ps("p-d1-b")}'],false,${PAST},${PAST}),('channel:C_LAUNCH','Slack fact','ordinary',ARRAY['channel:C_LAUNCH'],false,${PAST},${PAST});
        INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
          ('f-sep','${sep}','/p.pdf','p.pdf','text/plain',32,'inbound','${A}','${sep}',${PAST},${PAST}),('f-2b','${ps("p-2b-ok")}','/r.md','r.md','text/plain',32,'inbound','${A}','${ps("p-2b-ok")}',${PAST},${PAST}),
          ('f-ja','${ps("p-ja")}','/a.pdf','a.pdf','text/plain',32,'inbound','${A}','${ps("p-ja")}',${PAST},${PAST}),('f-jb','${ps("p-jb")}','/b.pdf','b.pdf','text/plain',32,'inbound','${A}','${ps("p-jb")}',${PAST},${PAST});
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,persona_id,fire_and_forget,surface) VALUES
          ('s-m','group','${m2a}','web:${A}:m',${PAST},NULL,true,'web'),('s-sep','group','${sep}','web:${A}:sep',${PAST},NULL,true,'web'),
          ('s-lw','group','${sl}','web:${A}:l1',${PAST},NULL,true,'web'),('s-ls','channel','channel:C_LAUNCH','slack:C_LAUNCH:1765.001',${PAST},NULL,false,'slack');
        INSERT INTO public.participants(session_id,principal_id) VALUES ('s-lw','${A}'),('s-lw','${B}'),('s-lw','passive@acme.test'),('s-lw','${EXT}');
        INSERT INTO public.items(session_id,seq,kind,author,text,hidden,body,created_at) VALUES ('s-lw',1,'UserMessage','${SPK}','Launch.',false,'{"text":"Launch.","speakerId":"${SPK}"}',now()),('s-lw',2,'UserMessage','passive@acme.test','Receipt',true,'{"text":"Receipt"}',now());
        INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by) VALUES ('${personalScope(D)}','/in-wide.txt','${iw}','read','${D}'),('${personalScope(C)}','/launch.md','${sl}','read','${C}'),('${personalScope(B)}','/bob-own.md','${sl}','read','${B}');
        INSERT INTO public.soul_configs(id,json) VALUES ('${m2a}','{"scopeId":"${m2a}","content":"Escalation.","version":1}');
        INSERT INTO public.skills(id,json) VALUES ('sk-b','${skJ("sk-b", "persona:bot-2a-m", "deploy-check", dSig, A)}'),('sk-d','${skJ("sk-d", m2a, "deploy-check", dSig, A)}');
        INSERT INTO public.memory_tidy_profiles(id,json) VALUES ('persona:bot-2a-m','{"cronId":"cron-tb"}'),('${m2a}','{"cronId":"cron-tp"}');
        INSERT INTO public.crons(id,json) VALUES ('cron-tp','{"id":"cron-tp","ownerScopeId":"${m2a}","owner":"system:${m2a}","createdBy":"system:${m2a}","enabled":true,"schedule":{"everyMs":86400000},"action":"tidy","createdAt":${PAST}}');
        INSERT INTO public.sandbox_defaults(id,json) VALUES ('persona:bot-2a-m','{"sandboxId":"sb-b"}'),('${m2a}','{"sandboxId":"sb-p"}');
        INSERT INTO public.base_model_configs(id,json) VALUES ('persona:bot-2a-m','{"scopeId":"persona:bot-2a-m","modelId":"m-bot"}'),('${m2a}','{"scopeId":"${m2a}","modelId":"m-proj"}');
      `);
      await h.migrate();

      await t.assertSql(`
        SELECT replace(instructions,chr(10),'\\n')||'#'||(icon->>'value') FROM public.personas WHERE tenant_id=$1 AND id='bot-2a-m' => Existing.\\n\\n---\\n\\nEscalation.#🚨
        SELECT id FROM public.personas WHERE tenant_id=$1 AND id LIKE 'p-%' => p-2a-iw | p-2a-sep | p-2a-tf | p-ja | p-jb | p-slack
        SELECT max(version) FROM public.persona_versions WHERE tenant_id=$1 AND persona_id='bot-2a-m' => 2
        SELECT action FROM public.project_bot_map WHERE tenant_id=$1 AND bot_id='bot-2a-m' => merge
        SELECT text||':'||sensitivity||':'||source_unknown::int FROM public.memory_facts WHERE tenant_id=$1 AND deleted_at IS NULL AND text IN ('Dup fact','Second duplicate','Restricted duplicate') => Dup fact:unknown:1 | Second duplicate:unknown:1 | Restricted duplicate:restricted:1
        SELECT (deleted_at IS NULL)::int||':'||('channel:C_OPS'=ANY(sources))::int FROM public.memory_facts WHERE tenant_id=$1 AND text='Dup fact' ORDER BY (deleted_at IS NOT NULL) => 1:1 | 0:1
        SELECT (json->>'status')||'#'||(json->>'signature')||'#'||(json->'manifest'->>'name') FROM public.skills WHERE tenant_id=$1 AND id='sk-d' => archived#${dSig}#deploy-check
        SELECT (json->>'enabled')||':'||coalesce(json->>'archived','') FROM public.crons WHERE tenant_id=$1 AND id='cron-tp' => false:true
        SELECT environment_id FROM public.environment_attachments WHERE tenant_id=$1 AND scope_id='persona:bot-2a-m' => env-b
        SELECT json->>'sandboxId' FROM public.sandbox_defaults WHERE tenant_id=$1 AND id='persona:bot-2a-m' => sb-b
        SELECT json->>'modelId' FROM public.base_model_configs WHERE tenant_id=$1 AND id='persona:bot-2a-m' => m-bot
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-2a-m' => ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-2a-d1' => ${personalScope(A)}:owner:0 | team:t-ab:read:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-2b-ok' => channel:C_2B_OK:read:1 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-jc1' => channel:C_JOINT:read:1 | ${personalScope(A)}:owner:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='p-ja' => channel:C_JOINT:read:0 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='p-jb' => channel:C_JOINT:read:0 | ${personalScope(A)}:owner:0 | ${personalScope(C)}:write:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-jd1' => channel:C_JD1:read:1 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:read:0
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='p-slack' => channel:C_LAUNCH:read:0 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0
        SELECT persona_id||':'||grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id IN ('bot-c-wide','bot-c-x') AND grantee_scope_id IN ('${personalScope(A)}','${personalScope(B)}') => bot-c-x:${personalScope(A)}:read:0 | bot-c-x:${personalScope(B)}:read:0
        SELECT id||'='||coalesce(persona_id,'') FROM public.sessions WHERE tenant_id=$1 AND id IN ('s-sep','s-ls') => s-ls= | s-sep=bot-c-wide
        SELECT id||'='||owner_scope_id FROM public.file_artifacts WHERE tenant_id=$1 => f-2b=persona:bot-2b-ok | f-ja=persona:p-ja | f-jb=persona:p-jb | f-sep=persona:p-2a-sep
        SELECT json->>'audienceScopeId' FROM public.keychain_grants WHERE tenant_id=$1 AND id='g-dc' => persona:bot-jd1
        SELECT principal_id FROM public.participants WHERE tenant_id=$1 AND session_id='s-lw' => ${A} | ${B} | ${SPK}
        SELECT scope_id FROM public.memory_facts WHERE tenant_id=$1 AND text='Slack fact' => channel:C_LAUNCH
        SELECT path||':'||grantee_scope_id FROM public.acl_grants WHERE tenant_id=$1 => /bob-own.md:channel:C_LAUNCH | /bob-own.md:${personalScope(A)} | /in-wide.txt:${personalScope(A)} | /in-wide.txt:${personalScope(B)} | /launch.md:channel:C_LAUNCH | /launch.md:${personalScope(A)} | /launch.md:${personalScope(B)}
      `);
      await assertClean(h.owner, t.tid);
    } finally {
      await h.close();
    }
  });

  it("enforces exact expanded audience equality on asset-holding bots and caps new merged members on any active credential", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      const [aU, cU, skSig] = [foundingUserId(A), foundingUserId(C), sig("bot-skill")];
      const kinds = ["mem", "file", "dep-own", "dep-aud", "cron", "wh", "loop", "mon", "skill", "sb", "conn", "kc"];
      const assetBotRows = kinds.map((k) => `('bot-r-${k}','bot-r-${k}','','','${aU}',now(),now())`).join(",");
      const assetAccessRows = kinds
        .map(
          (k) =>
            `('bot-r-${k}','${personalScope(A)}','owner','${aU}',now(),false),('bot-r-${k}','${ps(`p-r-${k}`)}','read','${aU}',now(),true)`,
        )
        .join(",");
      const assetProjRows = kinds.map((k) => `('p-r-${k}','${projJ(`p-r-${k}`, A, [A, B])}')`).join(",");
      const ch = (id: string) => ({
        slackChannel: { channelId: id, channelName: id.toLowerCase(), linkedBy: A, linkedAt: PAST },
      });
      const inactiveGrant = (gid: string, extra: Record<string, unknown>) =>
        js({
          id: gid,
          credentialId: "c-inact",
          ownerId: A,
          orgId: "acme",
          audienceScopeId: "persona:bot-inact-kc",
          mode: "standing",
          purpose: "p",
          status: "active",
          createdAt: PAST,
          ...extra,
        });

      await t.tx(`
        ${userSql([[A], [B], [C]])}
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES
          ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','${C}','c','${C}','internal',false);
        INSERT INTO public.teams(team_id,name,created_by,created_at) VALUES
          ('t-ab','AB','${A}',${PAST}),('t-empty','Empty','${A}',${PAST}),('t-abc','ABC','${A}',${PAST});
        INSERT INTO public.team_members(team_id,principal_id,role,added_by,added_at) VALUES
          ('t-ab','${A}','member','${A}',${PAST}),('t-ab','Bob@Acme.Test','member','${A}',${PAST}),
          ('t-abc','${A}','member','${A}',${PAST}),('t-abc','${B}','member','${A}',${PAST}),('t-abc','${C}','member','${A}',${PAST});
        INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES
          ${assetBotRows},
          ('bot-r-ch','bot-r-ch','','','${aU}',now(),now()),('bot-r-other','bot-r-other','','','${cU}',now(),now()),
          ('bot-f-mem','bot-f-mem','','','${aU}',now(),now()),('bot-t-eq','bot-t-eq','','','${aU}',now(),now()),
          ('bot-t-empty','bot-t-empty','','','${aU}',now(),now()),('bot-t-wide','bot-t-wide','','','${aU}',now(),now()),
          ('bot-own-team','bot-own-team','','','${aU}',now(),now()),('bot-own-exp','bot-own-exp','','','${aU}',now(),now()),
          ('bot-read-keep','bot-read-keep','','','${aU}',now(),now()),('bot-own-ch','bot-own-ch','','','${aU}',now(),now()),
          ('bot-inact-kc','bot-inact-kc','','','${aU}',now(),now());
        INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at)
          SELECT id,1,name,description,instructions,created_by,created_at FROM public.personas WHERE tenant_id=public.qm_bound_tenant();
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES
          ${assetAccessRows},
          ('bot-r-ch','${personalScope(A)}','owner','${aU}',now(),false),('bot-r-ch','channel:C_REV','read','${aU}',now(),true),('bot-r-ch','${ps("p-r-ch")}','read','${aU}',now(),false),
          ('bot-r-other','${personalScope(C)}','owner','${cU}',now(),false),('bot-r-other','${ps("p-r-other")}','read','${cU}',now(),true),
          ('bot-f-mem','${personalScope(A)}','owner','${aU}',now(),false),('bot-f-mem','${personalScope(C)}','read','${aU}',now(),false),('bot-f-mem','${ps("p-f-mem")}','read','${aU}',now(),true),
          ('bot-t-eq','${personalScope(A)}','owner','${aU}',now(),false),('bot-t-eq','team:t-ab','read','${aU}',now(),false),('bot-t-eq','${ps("p-t-eq")}','read','${aU}',now(),true),
          ('bot-t-empty','${personalScope(A)}','owner','${aU}',now(),false),('bot-t-empty','team:t-empty','read','${aU}',now(),false),('bot-t-empty','${ps("p-t-empty")}','read','${aU}',now(),true),
          ('bot-t-wide','${personalScope(A)}','owner','${aU}',now(),false),('bot-t-wide','team:t-abc','read','${aU}',now(),false),('bot-t-wide','${ps("p-t-wide")}','read','${aU}',now(),true),
          ('bot-own-team','${personalScope(A)}','owner','${aU}',now(),false),('bot-own-team','team:t-ab','read','${aU}',now(),false),('bot-own-team','${ps("p-own-team")}','read','${aU}',now(),true),
          ('bot-own-exp','${personalScope(A)}','owner','${aU}',now(),false),('bot-own-exp','${personalScope(B)}','write','${aU}',now(),false),('bot-own-exp','${ps("p-own-exp")}','read','${aU}',now(),true),
          ('bot-read-keep','${personalScope(A)}','owner','${aU}',now(),false),('bot-read-keep','${personalScope(B)}','read','${aU}',now(),false),('bot-read-keep','${ps("p-read-keep")}','read','${aU}',now(),true),
          ('bot-own-ch','${personalScope(A)}','owner','${aU}',now(),false),('bot-own-ch','channel:C_OWN','read','${aU}',now(),true),
          ('bot-inact-kc','${personalScope(A)}','owner','${aU}',now(),false),('bot-inact-kc','${ps("p-inact-kc")}','read','${aU}',now(),true);
        INSERT INTO public.projects(id,json) VALUES
          ${assetProjRows},
          ('p-r-ch','${projJ("p-r-ch", A, [A, B], ch("C_REV"))}'),('p-r-other','${projJ("p-r-other", A, [A, B])}'),
          ('p-f-mem','${projJ("p-f-mem", A, [A])}'),('p-t-eq','${projJ("p-t-eq", A, [A, B])}'),
          ('p-t-empty','${projJ("p-t-empty", A, [A])}'),('p-t-wide','${projJ("p-t-wide", A, [A, B])}'),
          ('p-own-team','${projJ("p-own-team", A, [A, B])}'),('p-own-exp','${projJ("p-own-exp", A, [A, B])}'),
          ('p-read-keep','${projJ("p-read-keep", A, [A, B])}'),('p-own-ch','${projJ("p-own-ch", A, [A, B], ch("C_OWN"))}'),
          ('p-inact-kc','${projJ("p-inact-kc", A, [A, B])}');
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
          ('persona:bot-r-mem','Bot secret','ordinary',ARRAY['persona:bot-r-mem'],false,${PAST},${PAST}),
          ('persona:bot-r-ch','Channel bot secret','ordinary',ARRAY['persona:bot-r-ch'],false,${PAST},${PAST}),
          ('persona:bot-r-other','Carol bot secret','ordinary',ARRAY['persona:bot-r-other'],false,${PAST},${PAST}),
          ('persona:bot-f-mem','Forward secret','ordinary',ARRAY['persona:bot-f-mem'],false,${PAST},${PAST}),
          ('persona:bot-t-empty','Empty team secret','ordinary',ARRAY['persona:bot-t-empty'],false,${PAST},${PAST}),
          ('persona:bot-t-wide','Wide team secret','ordinary',ARRAY['persona:bot-t-wide'],false,${PAST},${PAST}),
          ('persona:bot-read-keep','Read keep fact','ordinary',ARRAY['persona:bot-read-keep'],false,${PAST},${PAST});
        INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
          ('fa-r','persona:bot-r-file','/a.txt','a.txt','text/plain',16,'inbound','${A}','persona:bot-r-file',${PAST},${PAST}),
          ('fa-t','persona:bot-t-eq','/b.txt','b.txt','text/plain',16,'inbound','${A}','persona:bot-t-eq',${PAST},${PAST});
        INSERT INTO public.deployments(id,json) VALUES
          ('dep-own','{"id":"dep-own","ownerScopeId":"persona:bot-r-dep-own","createdBy":"${A}","createdAt":${PAST}}'),
          ('dep-aud','{"id":"dep-aud","ownerScopeId":"${personalScope(A)}","createdBy":"${A}","defaultAudience":{"sourceScopeId":"${personalScope(A)}","granteeScopeIds":["persona:bot-r-dep-aud"]},"createdAt":${PAST}}');
        INSERT INTO public.crons(id,json) VALUES ('cr-r','{"id":"cr-r","ownerScopeId":"persona:bot-r-cron","owner":"system:persona:bot-r-cron","createdBy":"${A}","enabled":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}');
        INSERT INTO public.webhooks(id,json) VALUES ('wh-r','{"id":"wh-r","ownerScopeId":"persona:bot-r-wh","owner":"system:persona:bot-r-wh","createdBy":"${A}","enabled":true,"action":"a","verification":{"scheme":"token","secret":"s"},"createdAt":${PAST}}');
        INSERT INTO public.loops(id,json) VALUES ('lp-r','{"id":"lp-r","ownerScopeId":"persona:bot-r-loop","owner":"system:persona:bot-r-loop","createdBy":"${A}","state":"active","createdAt":${PAST}}');
        INSERT INTO public.monitors(id,json) VALUES ('mn-r','{"id":"mn-r","ownerScopeId":"persona:bot-r-mon","owner":"system:persona:bot-r-mon","createdBy":"${A}","enabled":true,"createdAt":${PAST}}');
        INSERT INTO public.skills(id,json) VALUES ('sk-r','${skJ("sk-r", "persona:bot-r-skill", "bot-skill", skSig, A)}');
        INSERT INTO public.sandbox_resources(id,json) VALUES ('sb-r','${js(sb("sb-r", "e2b", "persona:bot-r-sb", false))}');
        INSERT INTO public.connector_clients(id,json) VALUES ('persona:bot-r-conn|github','{"id":"persona:bot-r-conn|github","scopeId":"persona:bot-r-conn","provider":"github","updatedAt":${PAST}}');
        ${grantSql("c-rkc", "g-rkc", A, "persona:bot-r-kc", "stripe")}
        ${grantSql("c-ot", "g-ot", A, "persona:bot-own-team", "linear")}
        ${grantSql("c-oe", "g-oe", A, "persona:bot-own-exp", "github")}
        ${grantSql("c-oc", "g-oc", A, ps("p-own-ch"), "pagerduty")}
        INSERT INTO public.keychain_credentials(id,json) VALUES ('c-inact','${js({ id: "c-inact", ownerId: A, orgId: "acme", service: "old", kind: "env", envKey: "OLD_KEY", secretEnc: encryptSecret("s-inact", KC_KEY), fingerprint: "fp-inact", createdAt: PAST, updatedAt: PAST })}');
        INSERT INTO public.keychain_grants(id,json) VALUES
          ('g-exp','${inactiveGrant("g-exp", { expiresAt: PAST })}'),
          ('g-rev','${inactiveGrant("g-rev", { status: "revoked" })}'),
          ('g-used','${inactiveGrant("g-used", { mode: "once", usedAt: PAST })}');
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,persona_id,fire_and_forget,surface) VALUES
          ('s-r-null','group','${ps("p-r-mem")}','web:${A}:r1',${PAST},NULL,true,'web'),
          ('s-r-pin','group','${ps("p-r-mem")}','web:${A}:r2',${PAST},'bot-r-mem',true,'web'),
          ('s-r-nw','group','${ps("p-r-mem")}','cron:r-nw',${PAST},'bot-r-mem',false,'cron'),
          ('s-r-other','group','${ps("p-r-other")}','web:${A}:ro',${PAST},'bot-r-other',true,'web');
      `);
      await h.migrate();

      const expectedCreated = [
        ...kinds.map((k) => `p-r-${k}`),
        "p-r-ch",
        "p-r-other",
        "p-f-mem",
        "p-t-empty",
        "p-t-wide",
      ];
      await t.assertSql(`
        SELECT id FROM public.personas WHERE tenant_id=$1 AND id LIKE 'p-%' => ${expectedCreated.join(" | ")}
        SELECT resource||':'||action||':'||detail FROM public.audit_log WHERE tenant_id=$1 AND resource IN ('p-r-mem','p-r-kc','p-r-ch','p-f-mem','p-t-eq','p-t-empty','p-t-wide','p-own-team','p-own-exp','p-read-keep','p-own-ch','p-inact-kc') => p-f-mem:project.migration.created:p-f-mem | p-inact-kc:project.migration.merged:bot-inact-kc | p-own-ch:project.migration.merged:bot-own-ch | p-own-exp:project.migration.merged:bot-own-exp | p-own-team:project.migration.merged:bot-own-team | p-r-ch:project.migration.created:p-r-ch | p-r-kc:project.migration.created:p-r-kc | p-r-mem:project.migration.created:p-r-mem | p-read-keep:project.migration.merged:bot-read-keep | p-t-empty:project.migration.created:p-t-empty | p-t-eq:project.migration.merged:bot-t-eq | p-t-wide:project.migration.created:p-t-wide
        SELECT persona_id||':'||grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id LIKE 'bot-r-%' AND grantee_scope_id='${personalScope(B)}' =>
        SELECT persona_id||':'||grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-r-other' => bot-r-other:${personalScope(C)}:owner
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-r-ch' => channel:C_REV:read:1 | ${personalScope(A)}:owner:0
        SELECT id||'='||coalesce(persona_id,'') FROM public.sessions WHERE tenant_id=$1 => s-r-null=p-r-mem | s-r-nw=p-r-mem | s-r-other=p-r-other | s-r-pin=p-r-mem
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-t-eq' => ${personalScope(A)}:owner | team:t-ab:read
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-own-team' => ${personalScope(A)}:owner | team:t-ab:read
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-own-exp' => ${personalScope(A)}:owner | ${personalScope(B)}:write
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-read-keep' => ${personalScope(A)}:owner | ${personalScope(B)}:read
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-own-ch' => channel:C_OWN:read:1 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:read:0
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-inact-kc' => ${personalScope(A)}:owner | ${personalScope(B)}:write
      `);
      await assertClean(h.owner, t.tid);
    } finally {
      await h.close();
    }
  });

  it("blocks every widening project-shared bot and preserves team-based roles and revocation on merge", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      const [aU, cU] = [foundingUserId(A), foundingUserId(C)];
      const ch = (id: string) => ({
        slackChannel: { channelId: id, channelName: id.toLowerCase(), linkedBy: A, linkedAt: PAST },
      });
      await t.tx(`
        ${userSql([[A], [B], [C]])}
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES
          ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','${C}','c','${C}','internal',false);
        INSERT INTO public.teams(team_id,name,created_by,created_at) VALUES ('t-ab','AB','${A}',${PAST});
        INSERT INTO public.team_members(team_id,principal_id,role,added_by,added_at) VALUES
          ('t-ab','${A}','member','${A}',${PAST}),('t-ab','${B}','member','${A}',${PAST});
        INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES
          ('bot-exact-m','bot-exact-m','','','${aU}',now(),now()),('bot-u-mem','bot-u-mem','','','${aU}',now(),now()),
          ('bot-u-carol','bot-u-carol','','','${cU}',now(),now()),('bot-u-free','bot-u-free','','','${cU}',now(),now()),
          ('bot-u-team','bot-u-team','','','${aU}',now(),now()),('bot-mb-pin','bot-mb-pin','','','${aU}',now(),now()),
          ('bot-mb-unpin','bot-mb-unpin','','','${aU}',now(),now()),('bot-team-read','bot-team-read','','','${aU}',now(),now()),
          ('bot-team-write','bot-team-write','','','${aU}',now(),now()),('bot-team-ch','bot-team-ch','','','${aU}',now(),now());
        INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at)
          SELECT id,1,name,description,instructions,created_by,created_at FROM public.personas WHERE tenant_id=public.qm_bound_tenant();
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES
          ('bot-exact-m','${personalScope(A)}','owner','${aU}',now(),false),('bot-exact-m','${personalScope(B)}','write','${aU}',now(),false),('bot-exact-m','${ps("p-unpin-merge")}','read','${aU}',now(),true),
          ('bot-u-mem','${personalScope(A)}','owner','${aU}',now(),false),('bot-u-mem','${ps("p-unpin-merge")}','read','${aU}',now(),false),
          ('bot-u-carol','${personalScope(C)}','owner','${cU}',now(),false),('bot-u-carol','${ps("p-unpin-merge")}','read','${cU}',now(),false),
          ('bot-u-free','${personalScope(C)}','owner','${cU}',now(),false),('bot-u-free','${ps("p-unpin-merge")}','read','${cU}',now(),false),
          ('bot-u-team','${personalScope(A)}','owner','${aU}',now(),false),('bot-u-team','team:t-ab','read','${aU}',now(),false),('bot-u-team','${ps("p-unpin-merge")}','read','${aU}',now(),false),
          ('bot-mb-pin','${personalScope(A)}','owner','${aU}',now(),false),('bot-mb-pin','${ps("p-multi-block")}','read','${aU}',now(),true),
          ('bot-mb-unpin','${personalScope(A)}','owner','${aU}',now(),false),('bot-mb-unpin','${personalScope(B)}','read','${aU}',now(),false),('bot-mb-unpin','${ps("p-multi-block")}','read','${aU}',now(),false),
          ('bot-team-read','${personalScope(A)}','owner','${aU}',now(),false),('bot-team-read','team:t-ab','read','${aU}',now(),false),('bot-team-read','${ps("p-team-read")}','read','${aU}',now(),true),
          ('bot-team-write','${personalScope(A)}','owner','${aU}',now(),false),('bot-team-write','team:t-ab','write','${aU}',now(),false),('bot-team-write','${ps("p-team-write")}','read','${aU}',now(),true),
          ('bot-team-ch','${personalScope(A)}','owner','${aU}',now(),false),('bot-team-ch','team:t-ab','read','${aU}',now(),false),('bot-team-ch','channel:C_TCH','read','${aU}',now(),true);
        INSERT INTO public.projects(id,json) VALUES
          ('p-unpin-merge','${projJ("p-unpin-merge", A, [A, B])}'),
          ('p-multi-block','${projJ("p-multi-block", A, [A, B], ch("C_MB"))}'),
          ('p-team-read','${projJ("p-team-read", A, [A, B])}'),
          ('p-team-write','${projJ("p-team-write", A, [A, B])}'),
          ('p-team-ch','${projJ("p-team-ch", A, [A, B], ch("C_TCH"))}');
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES
          ('persona:bot-exact-m','Exact fact','ordinary',ARRAY['persona:bot-exact-m'],false,${PAST},${PAST}),
          ('persona:bot-u-mem','Unpinned mem','ordinary',ARRAY['persona:bot-u-mem'],false,${PAST},${PAST}),
          ('persona:bot-u-team','Team mem','ordinary',ARRAY['persona:bot-u-team'],false,${PAST},${PAST}),
          ('persona:bot-mb-pin','Pinned block','ordinary',ARRAY['persona:bot-mb-pin'],false,${PAST},${PAST}),
          ('persona:bot-mb-unpin','Channel block','ordinary',ARRAY['persona:bot-mb-unpin'],false,${PAST},${PAST}),
          ('persona:bot-team-write','Team write mem','ordinary',ARRAY['persona:bot-team-write'],false,${PAST},${PAST}),
          ('persona:bot-team-ch','Team ch mem','ordinary',ARRAY['persona:bot-team-ch'],false,${PAST},${PAST});
        INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
          ('fa-uc','persona:bot-u-carol','/c.txt','c.txt','text/plain',16,'inbound','${C}','persona:bot-u-carol',${PAST},${PAST}),
          ('fa-tr','persona:bot-team-read','/t.txt','t.txt','text/plain',16,'inbound','${A}','persona:bot-team-read',${PAST},${PAST});
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,persona_id,fire_and_forget,surface) VALUES
          ('s-um-w1','group','${ps("p-unpin-merge")}','web:${A}:um1',${PAST},'bot-u-mem',true,'web'),
          ('s-um-nw1','group','${ps("p-unpin-merge")}','cron:um1',${PAST},'bot-u-mem',false,'cron'),
          ('s-um-w2','group','${ps("p-unpin-merge")}','web:${A}:um2',${PAST},'bot-u-carol',true,'web'),
          ('s-um-nw2','group','${ps("p-unpin-merge")}','cron:um2',${PAST},'bot-u-carol',false,'cron'),
          ('s-um-free','group','${ps("p-unpin-merge")}','web:${A}:umf',${PAST},'bot-u-free',true,'web'),
          ('s-um-team','group','${ps("p-unpin-merge")}','web:${A}:umt',${PAST},'bot-u-team',true,'web'),
          ('s-mb-pw','group','${ps("p-multi-block")}','web:${A}:mb1',${PAST},'bot-mb-pin',true,'web'),
          ('s-mb-uw','group','${ps("p-multi-block")}','web:${A}:mb2',${PAST},'bot-mb-unpin',true,'web'),
          ('s-mb-unw','group','${ps("p-multi-block")}','cron:mb2',${PAST},'bot-mb-unpin',false,'cron');
      `);
      await h.migrate();

      await t.assertSql(`
        SELECT project_id||':'||action||':'||bot_id FROM public.project_bot_map WHERE tenant_id=$1 => p-multi-block:create:p-multi-block | p-team-ch:merge:bot-team-ch | p-team-read:merge:bot-team-read | p-team-write:merge:bot-team-write | p-unpin-merge:merge:bot-exact-m
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-exact-m' => ${personalScope(A)}:owner | ${personalScope(B)}:write
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-u-mem' => ${personalScope(A)}:owner
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-u-carol' => ${personalScope(C)}:owner
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-u-free' => ${personalScope(A)}:read | ${personalScope(B)}:read | ${personalScope(C)}:owner
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-u-team' => ${personalScope(A)}:owner | team:t-ab:read
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-mb-pin' => ${personalScope(A)}:owner
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-mb-unpin' => ${personalScope(A)}:owner | ${personalScope(B)}:read
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='p-multi-block' => channel:C_MB:read:0 | ${personalScope(A)}:owner:0 | ${personalScope(B)}:write:0
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-team-read' => ${personalScope(A)}:owner | team:t-ab:read
        SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-team-write' => ${personalScope(A)}:owner | team:t-ab:write
        SELECT grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id='bot-team-ch' => channel:C_TCH:read:1 | ${personalScope(A)}:owner:0 | team:t-ab:read:0
        SELECT id||'='||coalesce(persona_id,'') FROM public.sessions WHERE tenant_id=$1 => s-mb-pw=p-multi-block | s-mb-unw=p-multi-block | s-mb-uw=p-multi-block | s-um-free=bot-u-free | s-um-nw1=bot-exact-m | s-um-nw2=bot-exact-m | s-um-team=bot-u-team | s-um-w1=bot-exact-m | s-um-w2=bot-exact-m
      `);
      await h.boundLinks(t.tid, async () => {
        const teams = createPostgresTeamStore(h.appDb, { enabled: async () => true }, "org:acme");
        const bots = createPersonaService({
          store: createPostgresPersonaStore(h.appDb),
          teams,
          sessions: createPostgresSessionStore(h.appDb),
          orgScope: "org:acme",
          isActive: () => true,
          memberOf: async () => [],
        });
        assert.equal(await bots.role(B, "bot-team-read"), "read");
        assert.equal((await bots.update(B, "bot-team-read", { description: "nope" })).status, "forbidden");
        assert.equal(await bots.role(B, "bot-team-write"), "write");
        assert.equal(await bots.role(B, "bot-team-ch"), "read");
        assert.equal(await bots.role(B, "bot-u-team"), "read");
        assert.equal(await bots.role(B, "bot-u-mem"), null);
        await t.tx(`DELETE FROM public.team_members WHERE team_id='t-ab' AND principal_id='${B}'`);
        assert.equal(await bots.role(B, "bot-team-read"), null);
        assert.equal(await bots.role(B, "bot-team-write"), null);
        assert.equal(await bots.role(B, "bot-team-ch"), null);
        assert.equal(await bots.role(B, "bot-u-team"), null);
        assert.equal(await bots.role(B, "bot-exact-m"), "write");
      });
      await assertClean(h.owner, t.tid);
    } finally {
      await h.close();
    }
  });

  it("covers tenant-scoped org inherited roles without wildcarding or skipping linked channels", async () => {
    const h = await mkEnv({ tenants: 2 });
    const [tEq, tWide] = [h.t(h.tenants[0]!), h.t(h.tenants[1]!)];
    try {
      const aU = foundingUserId(A);
      const mkBots = (ids: string[]) =>
        `INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES ${ids.map((id) => `('${id}','${id}','','','${aU}',now(),now())`).join(",")};
         INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) SELECT id,1,name,description,instructions,created_by,created_at FROM public.personas WHERE tenant_id=public.qm_bound_tenant();`;
      const ch = (id: string) => ({
        slackChannel: { channelId: id, channelName: id.toLowerCase(), linkedBy: A, linkedAt: PAST },
      });
      await tEq.tx(`
        ${userSql([[A], [B], ["off@acme.test", undefined, true]])}
        INSERT INTO public.users(id,primary_alias,kind,first_seen_at,source) VALUES ('${foundingUserId("app-u")}','app-u','app',now(),'admin');
        INSERT INTO public.user_links(alias_id,user_id,evidence,created_at) VALUES ('app-u','${foundingUserId("app-u")}','primary',now());
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','${EXT}','g','${EXT}','external',false),('acme','slackbot@acme.test','bot','slackbot@acme.test','internal',true);
        ${mkBots(["bot-org-eq", "bot-org-w", "bot-org-ch", "bot-org-ch-blk", "bot-org-wrong", "bot-org-wrong-a"])}
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('bot-org-eq','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-eq','org:acme','read','${aU}',now(),false),('bot-org-eq','${ps("p-org-eq")}','read','${aU}',now(),true),('bot-org-w','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-w','org:acme','write','${aU}',now(),false),('bot-org-w','${ps("p-org-w")}','read','${aU}',now(),true),('bot-org-ch','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-ch','org:acme','read','${aU}',now(),false),('bot-org-ch','${ps("p-org-ch")}','read','${aU}',now(),true),('bot-org-ch-blk','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-ch-blk','org:acme','read','${aU}',now(),false),('bot-org-ch-blk','${ps("p-org-ch-blk")}','read','${aU}',now(),true),('bot-org-wrong','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-wrong','org:other','read','${aU}',now(),false),('bot-org-wrong','${ps("p-org-wrong")}','read','${aU}',now(),true),('bot-org-wrong-a','${personalScope(A)}','owner','${aU}',now(),false),('bot-org-wrong-a','org:other','read','${aU}',now(),false),('bot-org-wrong-a','${ps("p-org-wrong-a")}','read','${aU}',now(),true);
        INSERT INTO public.projects(id,json) VALUES ('p-org-eq','${projJ("p-org-eq", A, [A, B])}'),('p-org-w','${projJ("p-org-w", A, [A, B])}'),('p-org-ch','${projJ("p-org-ch", A, [A, B], ch("C_OCH"))}'),('p-org-ch-blk','${projJ("p-org-ch-blk", A, [A, B], ch("C_OCHB"))}'),('p-org-wrong','${projJ("p-org-wrong", A, [A, B])}'),('p-org-wrong-a','${projJ("p-org-wrong-a", A, [A, B])}');
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES ('persona:bot-org-eq','Eq fact','ordinary',ARRAY['persona:bot-org-eq'],false,${PAST},${PAST}),('persona:bot-org-ch-blk','Ch blk fact','ordinary',ARRAY['persona:bot-org-ch-blk'],false,${PAST},${PAST}),('persona:bot-org-wrong-a','Wrong org fact','ordinary',ARRAY['persona:bot-org-wrong-a'],false,${PAST},${PAST});
      `);
      await tWide.tx(`
        ${userSql([[A], [B]])}
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('beta','${A}','a','${A}','internal',false),('beta','${B}','b','${B}','internal',false),('beta','passive@beta.test','p','passive@beta.test','internal',false);
        ${mkBots(["bot-beta-wide", "bot-beta-u", "bot-beta-acme"])}
        INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('bot-beta-wide','${personalScope(A)}','owner','${aU}',now(),false),('bot-beta-wide','org:beta','read','${aU}',now(),false),('bot-beta-wide','${ps("p-beta-wide")}','read','${aU}',now(),true),('bot-beta-u','${personalScope(A)}','owner','${aU}',now(),false),('bot-beta-u','org:beta','read','${aU}',now(),false),('bot-beta-u','${ps("p-beta-wide")}','read','${aU}',now(),false),('bot-beta-acme','${personalScope(A)}','owner','${aU}',now(),false),('bot-beta-acme','org:acme','read','${aU}',now(),false),('bot-beta-acme','${ps("p-beta-acme")}','read','${aU}',now(),true);
        INSERT INTO public.projects(id,json) VALUES ('p-beta-wide','${projJ("p-beta-wide", A, [A, B], { orgId: "beta" })}'),('p-beta-acme','${projJ("p-beta-acme", A, [A, B], { orgId: "beta" })}');
        INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('fa-bw','${ps("p-beta-wide")}','/b.txt','b.txt','text/plain',16,'inbound','${A}','${ps("p-beta-wide")}',${PAST},${PAST});
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES ('persona:bot-beta-u','Beta u fact','ordinary',ARRAY['persona:bot-beta-u'],false,${PAST},${PAST}),('persona:bot-beta-acme','Wrong tenant org','ordinary',ARRAY['persona:bot-beta-acme'],false,${PAST},${PAST});
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,persona_id,fire_and_forget,surface) VALUES ('s-beta-u','group','${ps("p-beta-wide")}','web:${A}:bu',${PAST},'bot-beta-u',true,'web');
      `);
      await h.migrate();
      await tEq.assertSql(`
        SELECT project_id||':'||action||':'||bot_id FROM public.project_bot_map WHERE tenant_id=$1 => p-org-ch-blk:create:p-org-ch-blk | p-org-ch:merge:bot-org-ch | p-org-eq:merge:bot-org-eq | p-org-w:merge:bot-org-w | p-org-wrong-a:create:p-org-wrong-a | p-org-wrong:merge:bot-org-wrong
        SELECT persona_id||':'||grantee_scope_id||':'||role||':'||pinned::int FROM public.persona_access WHERE tenant_id=$1 AND persona_id LIKE 'bot-org-%' => bot-org-ch-blk:org:acme:read:0 | bot-org-ch-blk:${personalScope(A)}:owner:0 | bot-org-ch:channel:C_OCH:read:0 | bot-org-ch:org:acme:read:0 | bot-org-ch:${personalScope(A)}:owner:0 | bot-org-eq:org:acme:read:0 | bot-org-eq:${personalScope(A)}:owner:0 | bot-org-w:org:acme:write:0 | bot-org-w:${personalScope(A)}:owner:0 | bot-org-wrong-a:org:other:read:0 | bot-org-wrong-a:${personalScope(A)}:owner:0 | bot-org-wrong:org:other:read:0 | bot-org-wrong:${personalScope(A)}:owner:0 | bot-org-wrong:${personalScope(B)}:write:0
      `);
      await tWide.assertSql(`
        SELECT project_id||':'||action||':'||bot_id FROM public.project_bot_map WHERE tenant_id=$1 => p-beta-acme:create:p-beta-acme | p-beta-wide:create:p-beta-wide
        SELECT persona_id||':'||grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id LIKE 'bot-beta-%' => bot-beta-acme:org:acme:read | bot-beta-acme:${personalScope(A)}:owner | bot-beta-u:org:beta:read | bot-beta-u:${personalScope(A)}:owner | bot-beta-wide:org:beta:read | bot-beta-wide:${personalScope(A)}:owner
        SELECT id||'=' ||coalesce(persona_id,'') FROM public.sessions WHERE tenant_id=$1 => s-beta-u=bot-beta-u
      `);
      await h.boundLinks(tEq.tid, async () => {
        const bots = createPersonaService({
          store: createPostgresPersonaStore(h.appDb),
          sessions: createPostgresSessionStore(h.appDb),
          orgScope: "org:acme",
          isActive: (p) => p !== EXT,
          memberOf: async (p, s) => (p === EXT ? s.filter((x) => x === "channel:C_OCH") : []),
        });
        assert.equal(await bots.role(B, "bot-org-eq"), "read");
        assert.equal((await bots.update(B, "bot-org-eq", { description: "nope" })).status, "forbidden");
        assert.equal(await bots.role(B, "bot-org-w"), "write");
        assert.equal(await bots.role(EXT, "bot-org-ch"), "read");
        assert.equal(await bots.role(B, "bot-org-wrong"), "write");
        await tEq.tx(
          `DELETE FROM public.persona_access WHERE persona_id IN ('bot-org-eq','bot-org-w') AND grantee_scope_id='org:acme'`,
        );
        assert.equal(await bots.role(B, "bot-org-eq"), null);
        assert.equal(await bots.role(B, "bot-org-w"), null);
      });
      await assertClean(h.owner, tEq.tid);
      await assertClean(h.owner, tWide.tid);
    } finally {
      await h.close();
    }
  });

  it("matches live external invite, deactivation and guest precedence at cutover", async () => {
    await withEnv(
      async (h) => {
        const [tLive, tInactive] = [h.t(h.tenants[0]!), h.t(h.tenants[1]!)];
        const aU = foundingUserId(A);
        const [timedOwner, matePerm, timedReader] = [
          "timed-owner@ext.test",
          "mate-perm@ext.test",
          "timed-reader@ext.test",
        ];
        const [expTimed, manTimed, unseenExp, unseenMan, guestTimed, botTimed] = [
          "exp-timed@ext.test",
          "man-timed@ext.test",
          "unseen-exp@ext.test",
          "unseen-man@ext.test",
          "guest-timed@ext.test",
          "bot-timed@acme.test",
        ];
        const extJ = (email: string, expiresAt: number | null, kind?: "teammate") =>
          js({
            email,
            role: "member",
            expiresAt,
            ...(kind ? { kind } : {}),
            invitedBy: A,
            createdAt: PAST,
            updatedAt: PAST,
          });
        const mkBot = (id: string, projId: string) => `
          INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES ('${id}','${id}','','','${aU}',now(),now());
          INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) VALUES ('${id}',1,'${id}','','','${aU}',now());
          INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('${id}','${personalScope(A)}','owner','${aU}',now(),false),('${id}','org:acme','read','${aU}',now(),false),('${id}','${ps(projId)}','read','${aU}',now(),true);`;
        await tLive.tx(`
          ${userSql([[A], [B], [timedOwner, ["U01TOWNER"]], [matePerm, ["U01MPERM"]]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false);
          INSERT INTO public.external_members(id,json) VALUES
            ('${timedOwner}','${extJ(timedOwner, FUT)}'),
            ('${matePerm}','${extJ(matePerm, null, "teammate")}'),
            ('${timedReader}','${extJ("  Timed-Reader@Ext.Test  ", FUT)}');
          INSERT INTO public.deactivated_principals(id,json) VALUES
            ('U01TOWNER','{"principalId":"U01TOWNER","source":"directory-sync","at":${PAST}}'),
            ('U01MPERM','{"principalId":"U01MPERM","source":"directory-sync","at":${PAST}}'),
            ('${timedReader}','{"principalId":"${timedReader}","source":"directory-sync","at":${PAST}}');
          ${mkBot("bot-org-timed", "p-org-timed")}
          INSERT INTO public.projects(id,json) VALUES
            ('p-timed-own','${projJ("p-timed-own", "U01TOWNER", ["U01TOWNER"])}'),
            ('p-mate-own','${projJ("p-mate-own", "U01MPERM", ["U01MPERM"])}'),
            ('p-org-timed','${projJ("p-org-timed", A, [A, B, "U01TOWNER", "U01MPERM"])}');
          INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
            ('f-timed','${ps("p-org-timed")}','/t.md','t.md','text/plain',16,'inbound','${A}','${ps("p-org-timed")}',${PAST},${PAST});
        `);
        await tInactive.tx(`
          ${userSql([[A], [B], [expTimed], [manTimed, ["U01MANTIMED"]], [guestTimed, ["U01GTIMED"]], [botTimed, ["U01BTIMED"]]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES
            ('acme','${A}','a','${A}','internal',false),
            ('acme','${B}','b','${B}','internal',false),
            ('acme','U01GTIMED','g','u01gtimed','external',false),
            ('acme','U01BTIMED','bot','u01btimed','internal',true);
          INSERT INTO public.external_members(id,json) VALUES
            ('${expTimed}','${extJ(expTimed, PAST)}'),
            ('${manTimed}','${extJ(manTimed, FUT)}'),
            ('${unseenExp}','${extJ(unseenExp, PAST)}'),
            ('${unseenMan}','${extJ(unseenMan, FUT)}'),
            ('${guestTimed}','${extJ(guestTimed, FUT)}'),
            ('${botTimed}','${extJ(botTimed, FUT)}');
          INSERT INTO public.deactivated_principals(id,json) VALUES
            ('U01MANTIMED','{"principalId":"U01MANTIMED","source":"manual","at":${PAST}}'),
            ('${unseenMan}','{"principalId":"${unseenMan}","source":"manual","at":${PAST}}');
          ${mkBot("bot-org-ok", "p-org-ok")}
          INSERT INTO public.projects(id,json) VALUES
            ('p-exp-empty','${projJ("p-exp-empty", expTimed, [expTimed])}'),
            ('p-man-empty','${projJ("p-man-empty", manTimed, [manTimed])}'),
            ('p-guest-empty','${projJ("p-guest-empty", guestTimed, [guestTimed])}'),
            ('p-bot-empty','${projJ("p-bot-empty", botTimed, [botTimed])}'),
            ('p-org-ok','${projJ("p-org-ok", A, [A, B, expTimed, manTimed, guestTimed, botTimed], { slackChannel: { channelId: "C_GCH", channelName: "c_gch", linkedBy: A, linkedAt: PAST } })}');
          INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES
            ('f-ok','${ps("p-org-ok")}','/o.md','o.md','text/plain',16,'inbound','${A}','${ps("p-org-ok")}',${PAST},${PAST});
        `);
        await assert.rejects(h.migrate(), {
          message: `Reconcile owners with a live web invitation and a guest or bot directory identity before migrating tenant ${tInactive.tid} projects p-bot-empty, p-guest-empty`,
        });
        await tInactive.q(
          "UPDATE public.projects SET json=jsonb_set(json,'{ownerId}',to_jsonb($2::text)) WHERE tenant_id=$1 AND id IN ('p-bot-empty','p-guest-empty')",
          [A],
        );
        await h.migrate();
        await tLive.assertSql(`
          SELECT project_id||':'||action||':'||coalesce(bot_id,'') FROM public.project_bot_map WHERE tenant_id=$1 => p-mate-own:create:p-mate-own | p-org-timed:create:p-org-timed | p-timed-own:create:p-timed-own
          SELECT persona_id||':'||grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 => bot-org-timed:org:acme:read | bot-org-timed:${personalScope(A)}:owner | p-mate-own:${personalScope(matePerm)}:owner | p-org-timed:${personalScope(A)}:owner | p-org-timed:${personalScope(B)}:write | p-org-timed:${personalScope(matePerm)}:write | p-org-timed:${personalScope(timedOwner)}:write | p-timed-own:${personalScope(timedOwner)}:owner
          SELECT id||'='||owner_scope_id FROM public.file_artifacts WHERE tenant_id=$1 => f-timed=persona:p-org-timed
        `);
        await tInactive.assertSql(`
          SELECT project_id||':'||action||':'||coalesce(bot_id,'') FROM public.project_bot_map WHERE tenant_id=$1 => p-bot-empty:create:p-bot-empty | p-exp-empty:skip: | p-guest-empty:create:p-guest-empty | p-man-empty:skip: | p-org-ok:create:p-org-ok
          SELECT grantee_scope_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='p-org-ok' => channel:C_GCH:read | ${personalScope(A)}:owner | ${personalScope(B)}:write
          SELECT id||'='||owner_scope_id FROM public.file_artifacts WHERE tenant_id=$1 => f-ok=persona:p-org-ok
        `);
        const maps = createPostgresMapFactory(h.appDb);
        const idSvc = createIdentityService(maps.map<DeactivationRecord>("deactivated_principals"), {
          externalMembers: maps.map<ExternalMember>("external_members"),
        });
        await h.boundLinks(tLive.tid, async () => {
          await idSvc.refresh(true);
          const bots = createPersonaService({
            store: createPostgresPersonaStore(h.appDb),
            sessions: createPostgresSessionStore(h.appDb),
            orgScope: "org:acme",
            isActive: (p) => idSvc.isInternal(idSvc.classify(p)),
            memberOf: async () => [],
          });
          assert.equal(await bots.role("U01TOWNER", "p-timed-own"), "owner");
          assert.equal(await bots.role("U01MPERM", "p-mate-own"), "owner");
          assert.equal(await bots.role(timedReader, "bot-org-timed"), "read");
          assert.equal(await bots.role(timedReader, "p-org-timed"), null);
        });
        await h.boundLinks(tInactive.tid, async () => {
          await idSvc.refresh(true);
          const bots = createPersonaService({
            store: createPostgresPersonaStore(h.appDb),
            sessions: createPostgresSessionStore(h.appDb),
            orgScope: "org:acme",
            isActive: (p) => idSvc.isInternal(idSvc.classify(p)),
            memberOf: async (p, s) => (p === guestTimed ? s.filter((x) => x === "channel:C_GCH") : []),
          });
          assert.equal(await bots.role(B, "bot-org-ok"), "read");
          assert.equal(await bots.role(expTimed, "bot-org-ok"), null);
          assert.equal(await bots.role(manTimed, "bot-org-ok"), null);
          assert.equal(await bots.role(unseenMan, "bot-org-ok"), null);
          assert.equal(idSvc.classify(guestTimed, true).type, "guest");
          assert.equal(await bots.role(botTimed, "bot-org-ok"), "read");
          assert.equal(await bots.role(guestTimed, "bot-org-ok"), "read");
        });
        await assertClean(h.owner, tLive.tid);
        await assertClean(h.owner, tInactive.tid);
      },
      { tenants: 2 },
    );
  });

  it("preserves ownership and refuses migrations that need operator action", async () => {
    const mustRefuse = async (h: TestEnv, t: TenantHandle, proj: string, nProj: number) => {
      await assert.rejects(
        () => h.migrate(),
        (e: Error) => e.message.includes(t.tid) && e.message.includes(proj),
      );
      await t.assertSql(
        `SELECT count(*) FROM public.projects WHERE tenant_id=$1 => ${nProj}\nSELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true`,
      );
    };

    await withEnv(
      async (h) => {
        const [tAdm, tNoAdm] = [h.t(h.tenants[0]!), h.t(h.tenants[1]!)];
        const [cU, s4a] = [foundingUserId(C), ps("p-4a")];
        await tAdm.tx(`
          ${userSql([["admin@acme.test"], [B], [C], ["off@acme.test", [], true]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','admin@acme.test','ad','admin@acme.test','internal',false),('acme','${B}','b','${B}','internal',false);
          INSERT INTO public.admin_grants(principal_id,scope_id,role,granted_by,created_at) VALUES ('admin@acme.test','org:acme','org_admin','admin@acme.test',${PAST});
          INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES ('bot-stray','bot-stray','','','${cU}',now(),now());
          INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) VALUES ('bot-stray',1,'bot-stray','','','${cU}',now());
          INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('bot-stray','${personalScope(C)}','owner','${cU}',now(),false),('bot-stray','${s4a}','read','${cU}',now(),false);
          INSERT INTO public.deactivated_principals(id,json) VALUES ('former@acme.test','{"principalId":"former@acme.test","source":"admin","at":${PAST}}');
          INSERT INTO public.command_policies(id,json) VALUES ('${s4a}','{"scopeId":"${s4a}","policy":{"mode":"allowlist","rules":[]}}');
          INSERT INTO public.soul_configs(id,json) VALUES ('${s4a}','{"scopeId":"${s4a}","content":"   ","version":1}');
          INSERT INTO public.projects(id,json) VALUES ('p-4a','${projJ("p-4a", "former@acme.test", ["former@acme.test"])}'),('p-4a-off','${projJ("p-4a-off", "off@acme.test", ["off@acme.test"])}'),('p-4b-adm','${projJ("p-4b-adm", "former@acme.test", ["former@acme.test", B])}'),('p-eo-skip','${projJ("p-eo-skip", "", [])}');
          INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('f-4ba','${ps("p-4b-adm")}','/h.md','h.md','text/plain',16,'inbound','former@acme.test','${ps("p-4b-adm")}',${PAST},${PAST});
        `);
        await tNoAdm.tx(`
          ${userSql([["off-beta@acme.test", [], true]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('beta','erin-beta@acme.test','e','erin-beta@acme.test','internal',false),('beta','frank-beta@acme.test','f','frank-beta@acme.test','internal',false);
          INSERT INTO public.projects(id,json) VALUES ('p-4b-na','${projJ("p-4b-na", "off-beta@acme.test", ["off-beta@acme.test", "erin-beta@acme.test", "frank-beta@acme.test"], { orgId: "beta" })}');
          INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('f-4bn','${ps("p-4b-na")}','/b.md','b.md','text/plain',16,'inbound','erin-beta@acme.test','${ps("p-4b-na")}',${PAST},${PAST});
        `);
        await h.migrate();
        const handover = createPersonaHandover({
          store: createPostgresPersonaStore(h.appDb),
          isActive: (p) => p !== "former@acme.test",
          orgAdmins: async () =>
            (await createPostgresAdminGrantStore(h.appDb).all(ambientTenant())).filter((g) => g.role === "org_admin"),
          auditLog: createPostgresAuditLog(h.appDb),
        });
        await h.boundLinks(tAdm.tid, async () => {
          assert.ok(
            (await handover.adoptOrphans()).some((x) => x.persona.id === "p-4b-adm" && x.to === "admin@acme.test"),
          );
        });
        await tAdm.assertSql(
          `SELECT count(*) FROM public.personas WHERE tenant_id=$1 AND id IN ('p-4a','p-4a-off','p-eo-skip') => 0\nSELECT action FROM public.project_bot_map WHERE tenant_id=$1 AND project_id='p-4a' AND bot_id IS NULL => skip\nSELECT (count(*) >= 2)::int FROM public.audit_log WHERE tenant_id=$1 AND action='project.migration.skipped_empty_orphaned' => 1`,
        );
        await tNoAdm.assertSql(
          `SELECT persona_id||':'||role FROM public.persona_access WHERE tenant_id=$1 AND grantee_scope_id='${personalScope("erin-beta@acme.test")}' => p-4b-na:owner\nSELECT (count(*) >= 1)::int FROM public.audit_log WHERE tenant_id=$1 AND action='project.migration.owner_handover_no_admin' => 1`,
        );
        await assertClean(h.owner);
      },
      { tenants: 2 },
    );

    await withEnv(async (h) => {
      const tCap = h.t(h.tenants[0]!);
      const [capSc, cap4a] = [ps("p-cap"), ps("p-4a-cap")];
      await tCap.tx(
        `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false); INSERT INTO public.deactivated_principals(id,json) VALUES ('gone@acme.test','{"principalId":"gone@acme.test","source":"admin","at":${PAST}}'); INSERT INTO public.projects(id,json) VALUES ('p-cap','${projJ("p-cap", A, [A])}'),('p-col','${projJ("p-col", A, [A])}'),('p-4a-cap','${projJ("p-4a-cap", "gone@acme.test", ["gone@acme.test"])}'); INSERT INTO public.spend_limit_configs(id,json) VALUES ('${cap4a}','{"scopeId":"${cap4a}","limit":{"dailyUsd":50}}');`,
      );
      for (const limit of [{ dailyUsd: 25 }, { monthlyUsd: 100 }]) {
        await tCap.kv("spend_limit_configs", capSc, { scopeId: capSc, limit });
        await mustRefuse(h, tCap, "p-cap", 3);
      }
      await tCap.kv("spend_limit_configs", capSc, { scopeId: capSc, limit: {} });
      await h.migrate();
      await tCap.assertSql(`SELECT id FROM public.personas WHERE tenant_id=$1 => p-cap | p-col`);
      await assertClean(h.owner, tCap.tid);
    });

    await withEnv(async (h) => {
      const tSb = h.t(h.tenants[0]!);
      const sbSc = ps("p-unadopted");
      await tSb.tx(
        `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false); INSERT INTO public.projects(id,json) VALUES ('p-unadopted','${projJ("p-unadopted", A, [A])}'); INSERT INTO public.e2b_sandbox_bodies(id,json) VALUES ('${sbSc}','{"sandboxId":"e2b-live-99","lastActivityMs":${PAST}}');`,
      );
      const sbSpec = `body | e2b_sandbox_bodies | id='${sbSc}' | id||':'||json::text`;
      const sbBefore = await tSb.hashes(sbSpec);
      for (const bad of [null, sb("sb-wrong-be", "render", sbSc, true), sb("sb-non-leg", "e2b", sbSc, false)]) {
        if (bad) await tSb.kv("sandbox_resources", bad.id as string, bad);
        await mustRefuse(h, tSb, "p-unadopted", 1);
        assert.deepEqual(await tSb.hashes(sbSpec), sbBefore);
      }
      await tSb.q("DELETE FROM public.sandbox_resources WHERE tenant_id=$1");
      await tSb.kv("sandbox_resources", "sb-ok-e2b", sb("sb-ok-e2b", "e2b", sbSc, true));
      await tSb.kv("sandbox_defaults", sbSc, { sandboxId: "sb-ok-e2b" });
      const sbFull = `${sbSpec}\nback | sandbox_resources | id='sb-ok-e2b' | json->>'backingScopeId'`;
      const sbAdopted = await tSb.hashes(sbFull);
      await h.migrate();
      await tSb.assertSql(
        "SELECT json->>'ownerScopeId' FROM public.sandbox_resources WHERE tenant_id=$1 AND id='sb-ok-e2b' => persona:p-unadopted\nSELECT json->>'sandboxId' FROM public.sandbox_defaults WHERE tenant_id=$1 AND id='persona:p-unadopted' => sb-ok-e2b",
      );
      assert.deepEqual(await tSb.hashes(sbFull), sbAdopted);
      await assertClean(h.owner, tSb.tid, { tables: { e2b_sandbox_bodies: [sbSc] }, sbRes: ["sb-ok-e2b"] });
    });

    await withEnv(async (h) => {
      const tSw = h.t(h.tenants[0]!);
      const swSc = ps("p-swarm");
      await tSw.tx(
        `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false); INSERT INTO public.projects(id,json) VALUES ('p-swarm','${projJ("p-swarm", A, [A])}');`,
      );
      const child = (id: string, x: Record<string, unknown>) => ({
        id,
        parentId: "sw-1",
        threadRef: `web:${A}:${id}`,
        depth: 1,
        context: {},
        attempts: 1,
        ...x,
      });
      await tSw.tx(
        "INSERT INTO public.runs(id,session_id,status,request,created_at) VALUES ('r1','swarm:sw-1:w1','pending','{}',1)",
      );
      const qMsg = {
        id: "m1",
        seq: 1,
        senderId: "sw-1",
        senderSessionId: "s1",
        author: "agent",
        actorId: A,
        text: "go",
        audience: ["w1"],
        createdAt: PAST,
        notifications: { w1: { state: "queued", runId: "r1" } },
      };
      for (const live of [
        swarm("sw-1", swSc, [child("w1", { state: "ready" })], { expiresAt: PAST }),
        swarm("sw-1", swSc, [child("w1", { state: "ready", control: "paused" })]),
        swarm("sw-1", swSc, [child("w1", { state: "failed", cleanupPending: true })]),
        swarm("sw-1", swSc, [child("w1", { state: "ready", control: "stopped" })], { pending: true }),
        swarm("sw-1", swSc, [child("w1", { state: "ready", control: "stopped" })], { messages: [qMsg] }),
      ]) {
        await tSw.kv("swarms", "sw-1", live);
        await mustRefuse(h, tSw, "p-swarm", 1);
      }
      await tSw.kv(
        "swarms",
        "sw-1",
        swarm("sw-1", swSc, [child("w1", { state: "ready", control: "stopped" }), child("w2", { state: "failed" })]),
      );
      await tSw.tx(
        "UPDATE public.runs SET status='failed', finished_at=2 WHERE tenant_id=qm_bound_tenant() AND id='r1'",
      );
      const swBefore = await tSw.hashes("sw | swarms | id='sw-1'");
      await h.migrate();
      await tSw.assertSql("SELECT id FROM public.personas WHERE tenant_id=$1 => p-swarm");
      assert.deepEqual(await tSw.hashes("sw | swarms | id='sw-1'"), swBefore);
      await assertClean(h.owner, tSw.tid, { tables: { swarms: ["sw-1"] } });
    });

    await withEnv(async (h) => {
      const tReg = h.t(h.tenants[0]!);
      const regSc = ps("p-reg");
      await tReg.tx(
        `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false); INSERT INTO public.projects(id,json) VALUES ('p-reg','${projJ("p-reg", A, [A])}');`,
      );
      for (const [recall, capture] of [
        [true, "off"],
        [false, "explicit"],
        [false, "all"],
      ] as const) {
        await tReg.kv("memory_registry", "org", {
          schema: 3,
          brains: [],
          bindings: [
            {
              id: "b1",
              brain: "main",
              scope: regSc,
              sourceId: "b",
              capture,
              recall,
              failOpen: true,
              label: "B",
              updatedAt: PAST,
              updatedBy: A,
            },
          ],
        });
        await mustRefuse(h, tReg, "p-reg", 1);
      }
      await tReg.kv("memory_registry", "org", {
        schema: 3,
        brains: [],
        bindings: [
          {
            id: "b1",
            brain: "main",
            scope: regSc,
            sourceId: "b",
            capture: "off",
            recall: false,
            failOpen: true,
            label: "B",
            updatedAt: PAST,
            updatedBy: A,
          },
        ],
      });
      await h.migrate();
      await tReg.assertSql(
        "SELECT id FROM public.personas WHERE tenant_id=$1 => p-reg\nSELECT json->'bindings'->0->>'scope' FROM public.memory_registry WHERE tenant_id=$1 AND id='org' => persona:p-reg",
      );
      await assertClean(h.owner, tReg.tid);
    });

    await withEnv(async (h) => {
      const tBadOw = h.t(h.tenants[0]!);
      await tBadOw.tx(
        `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false); INSERT INTO public.projects(id,json) VALUES ('p-eo-bad','${projJ("p-eo-bad", "   ", [A])}'); INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('f-eob','${ps("p-eo-bad")}','/x.md','x.md','text/plain',16,'inbound','${A}','${ps("p-eo-bad")}',${PAST},${PAST});`,
      );
      await mustRefuse(h, tBadOw, "p-eo-bad", 1);
      await tBadOw.kv("projects", "p-eo-bad", JSON.parse(projJ("p-eo-bad", A, [A])));
      await h.migrate();
      await tBadOw.assertSql("SELECT id FROM public.personas WHERE tenant_id=$1 => p-eo-bad");
      await assertClean(h.owner, tBadOw.tid);
    });
  });

  it("preserves implicit environment homes, backing IDs and existing Bot defaults", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    const store = createPostgresEnvironmentStore(h.appDb);
    const author = foundingUserId(A);
    try {
      await t.tx(userSql([[A], [B, [], true]]));
      await withTenant(t.tid, async () => {
        for (const [id, owner] of [
          ["orphan-env", B],
          ["attached-env", A],
          ["named-env", A],
        ] as const) {
          const old = ps(id);
          await t.kv("projects", id, JSON.parse(projJ(id, owner, owner === A ? [A] : [A, owner])));
          await store.create({ id: old, ownerActorId: `system:${old}`, name: id });
          if (id === "orphan-env") {
            await store.attach("group:existing", old, A);
            continue;
          }
          await t.tx(`
            INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at)
              VALUES ('bot-${id}','Bot','','','${author}',now(),now());
            INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,pinned)
              VALUES ('bot-${id}','${personalScope(A)}','owner','${author}',false),('bot-${id}','${old}','read','${author}',true);
          `);
          const target = `persona:bot-${id}`;
          const backing = id === "named-env" ? target : "existing-env";
          await store.create({ id: backing, ownerActorId: A });
          if (backing !== target) await store.attach(target, backing, A);
        }
        await h.migrate();
        for (const [scope, backing] of [
          ["persona:orphan-env", ps("orphan-env")],
          ["group:existing", ps("orphan-env")],
          ["persona:bot-attached-env", "existing-env"],
          ["persona:bot-named-env", "persona:bot-named-env"],
        ] as const)
          assert.equal(await resolveEnvironmentId(store, scope), backing);
        for (const [id, bot] of [
          ["orphan-env", "orphan-env"],
          ["attached-env", "bot-attached-env"],
          ["named-env", "bot-named-env"],
        ] as const) {
          assert.equal((await store.get(ps(id)))?.ownerActorId, `system:persona:${bot}`);
        }
      });
      await t.assertSql(
        `SELECT action FROM public.project_bot_map WHERE tenant_id=$1 AND project_id='orphan-env' => create`,
      );
    } finally {
      await h.close();
    }
  });

  it("keeps retired computers reachable until provider cleanup completes", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      await t.tx(userSql([[A, [], true], [B]]));
      for (const [id, state] of [
        ["pending", { cleanupPending: true }],
        ["error", { error: "provider unavailable" }],
        ["clean", {}],
      ] as const) {
        await t.kv("projects", id, JSON.parse(projJ(id, A, [A, B])));
        await t.kv("sandbox_resources", id, { ...sb(id, "e2b", ps(id)), state: "retired", ...state });
      }
      await h.migrate();
      await t.assertSql(`
        SELECT id FROM public.personas WHERE tenant_id=$1 => pending | error
        SELECT p.id||':'||(s.json->>'backingScopeId') FROM public.personas p JOIN public.sandbox_resources s ON s.tenant_id=p.tenant_id AND s.json->>'ownerScopeId'='persona:'||p.id WHERE p.tenant_id=$1 => pending:${ps("pending")} | error:${ps("error")}
        SELECT id FROM public.sandbox_resources WHERE tenant_id=$1 => pending | error
      `);
      await assertClean(h.owner, t.tid, { sbRes: ["pending", "error"] });
    } finally {
      await h.close();
    }
  });

  it("hands over only when no eligible admin remains", async () => {
    await withEnv(async (h) => {
      const t = h.t(h.tenants[0]!);
      await t.tx(`${userSql([[A, [], true], [B], [C, ["UADMIN"]]])}
        INSERT INTO public.projects(id,json) VALUES ('orphan','${projJ("orphan", A, [A, B])}');
        INSERT INTO public.channel_policy(org_id,container,orders,updated_at) VALUES ('acme','web-project-orphan','Keep notes.',${PAST});
        INSERT INTO public.channel_policy_history(org_id,container,orders,created_at) VALUES ('acme','web-project-orphan','Previous guidance',${PAST});
        INSERT INTO public.admin_grants(principal_id,scope_id,role,granted_by,created_at) VALUES ('UADMIN','org:acme','org_admin','${C}',${PAST});
      `);
      await t.kv("deactivated_principals", C, { principalId: C, source: "directory-sync", at: PAST });
      await assert.rejects(h.migrate(), (e: Error) => [t.tid, "orphan", "admin"].every((s) => e.message.includes(s)));
      await t.assertSql(
        "SELECT id FROM public.projects WHERE tenant_id=$1 => orphan\nSELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true",
      );
      await t.kv("deactivated_principals", C, { principalId: C, source: "manual", at: PAST });
      await h.migrate();
      await t.assertSql(`SELECT instructions FROM public.persona_versions WHERE tenant_id=$1 AND persona_id='orphan' => Keep notes.
        SELECT container FROM public.channel_policy WHERE tenant_id=$1
        SELECT container FROM public.channel_policy_history WHERE tenant_id=$1
        SELECT role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='orphan' AND grantee_scope_id='${personalScope(B)}' => owner`);
      await assertClean(h.owner, t.tid);
    });
    for (const [id, expiresAt, role] of [
      ["live", FUT, "write"],
      ["expired", PAST, "owner"],
      ["offboarded", FUT, "owner"],
    ] as const) {
      await withEnv(async (h) => {
        const t = h.t(h.tenants[0]!);
        await t.tx(`${userSql([[A, [], true], [B], [C, ["UADMIN"], id === "offboarded"]])}
          INSERT INTO public.admin_grants(principal_id,scope_id,role,granted_by,created_at) VALUES ('UADMIN','org:acme','org_admin','${C}',${PAST});
          INSERT INTO public.projects(id,json) VALUES ('${id}','${projJ(id, A, [A, B])}');
          INSERT INTO public.soul_configs(id,json) VALUES ('${ps(id)}','{"scopeId":"${ps(id)}","content":"Keep notes."}');`);
        await t.kv("external_members", C, {
          email: C,
          expiresAt,
          role: "org_admin",
          invitedBy: B,
          createdAt: PAST,
          updatedAt: PAST,
        });
        await t.kv("deactivated_principals", C, { principalId: C, source: "directory-sync", at: PAST });
        await h.migrate();
        await t.assertSql(
          `SELECT role FROM public.persona_access WHERE tenant_id=$1 AND persona_id='${id}' AND grantee_scope_id='${personalScope(B)}' => ${role}`,
        );
        await assertClean(h.owner, t.tid);
      });
    }
  });

  it("keeps project automations outside the original owner’s personal memory and credentials", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    try {
      const [pid, old, wRef] = ["p-trig", ps("p-trig"), `web:${A}:troot`];
      const [oPid, oOld, oRef] = ["p-other", ps("p-other"), `web:${C}:oroot`];
      await t.tx(`
        INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false),('acme','${B}','b','${B}','internal',false),('acme','${C}','c','${C}','internal',false);
        INSERT INTO public.directory_channels(org_id,channel_id,name,name_lc,is_private) VALUES ('acme','C_UNREL','unrel','unrel',true);
        INSERT INTO public.projects(id,json) VALUES ('${pid}','${projJ(pid, A, [A, B], { slackChannel: { channelId: "C_TRIG", channelName: "trig", linkedBy: A, linkedAt: PAST } })}'),('${oPid}','${projJ(oPid, C, [C], { slackChannel: { channelId: "C_OTHERP", channelName: "otherp", linkedBy: C, linkedAt: PAST } })}');
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,fire_and_forget,surface) VALUES ('s-tw','group','${old}','${wRef}',${PAST},true,'web'),('s-ow','group','${oOld}','${oRef}',${PAST},true,'web');
        INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES ('${personalScope(A)}','Alice private DM salary note','ordinary',ARRAY['${personalScope(A)}'],false,${PAST},${PAST}),('${old}','Project release checklist','ordinary',ARRAY['${old}'],false,${PAST},${PAST});
        ${grantSql("c-adm", "g-adm", A, personalScope(A), "alice_personal_bank")} ${grantSql("c-pt", "g-pt", A, old, "project_status_api")}
        INSERT INTO public.crons(id,json) VALUES
          ('c-sys','{"id":"c-sys","ownerScopeId":"${old}","owner":"system:${old}","createdBy":"${A}","enabled":true,"schedule":{"everyMs":60000},"action":"upkeep","createdAt":${PAST}}'),
          ('c-bound','{"id":"c-bound","ownerScopeId":"${old}","owner":"${B}","createdBy":"${B}","loopId":"l-prj","enabled":true,"schedule":{"everyMs":60000},"createdAt":${PAST}}'),
          ('c-web','{"id":"c-web","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"schedule":{"everyMs":60000},"action":"web","destination":{"type":"web","target":"${wRef}","audienceScopeId":"${old}","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}'),
          ('c-slk','{"id":"c-slk","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"schedule":{"everyMs":60000},"action":"slk","destination":{"type":"slack","target":"C_TRIG","audienceScopeId":"channel:C_TRIG","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}'),
          ('c-prj','{"id":"c-prj","ownerScopeId":"${old}","owner":"${A}","createdBy":"${B}","enabled":true,"schedule":{"everyMs":60000},"action":"chk","createdAt":${PAST}}'),
          ('c-unrel-ch','{"id":"c-unrel-ch","ownerScopeId":"${old}","owner":"${A}","createdBy":"${B}","enabled":true,"schedule":{"everyMs":60000},"action":"rcp","destination":{"type":"slack","target":"C_UNREL","audienceScopeId":"${old}","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}'),
          ('c-other-web','{"id":"c-other-web","ownerScopeId":"${old}","owner":"${A}","createdBy":"${B}","enabled":true,"schedule":{"everyMs":60000},"action":"rcp","destination":{"type":"web","target":"${oRef}","audienceScopeId":"${oOld}","project":{"id":"${oPid}","name":"${oPid}"}},"createdAt":${PAST}}'),
          ('c-unrel-grp','{"id":"c-unrel-grp","ownerScopeId":"${old}","owner":"${A}","createdBy":"${B}","enabled":true,"schedule":{"everyMs":60000},"action":"rcp","destination":{"type":"group","target":"G_UNREL","audienceScopeId":"group:G_UNREL"},"createdAt":${PAST}}');
        INSERT INTO public.webhooks(id,json) VALUES
          ('w-slk','{"id":"w-slk","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"action":"post","verification":{"scheme":"token","secret":"s1"},"destination":{"type":"slack","target":"C_TRIG","audienceScopeId":"channel:C_TRIG","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}'),
          ('w-prj','{"id":"w-prj","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"action":"triage","verification":{"scheme":"token","secret":"s2"},"createdAt":${PAST}}'),
          ('w-unrel','{"id":"w-unrel","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"action":"post","verification":{"scheme":"token","secret":"s3"},"destination":{"type":"slack","target":"C_UNREL","audienceScopeId":"channel:C_UNREL","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}');
        INSERT INTO public.loops(id,json) VALUES ('l-prj','{"id":"l-prj","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"state":"enabled","name":"L","playbook":"chk","successCondition":"ok","createdAt":${PAST}}');
        INSERT INTO public.monitors(id,json) VALUES ('m-prj','{"id":"m-prj","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"processId":"pm1","command":"tail","threadRef":"${wRef}","cursor":0,"expiresAt":${FUT},"destination":{"type":"principal","target":"${B}","audienceScopeId":"${old}","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}');
      `);
      await t.tx(`INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by)
        SELECT '${old}',ref,'${personalScope(B)}','write','${A}' FROM unnest(ARRAY['cron:c-slk','cron:c-web','cron:c-sys','cron:c-unrel-ch','webhook:w-slk']) ref`);
      const refused = {
        message: `Rehome or finish open Loop items and active Monitors before migrating (tenant/project): ${t.tid}/${pid}`,
      };
      await assert.rejects(h.migrate(), refused);
      const itemRef = `loop:l-prj:item:${hashId(["i-open"], 12)}`;
      const workRef = `loop:l-prj:fire:${hashId(["scheduled"], 12)}:item:${hashId(["i-open"], 12)}`;
      await t.tx(`
        INSERT INTO public.loops(id,json) VALUES ('l-system','{"id":"l-system","ownerScopeId":"${old}","owner":"system:${old}","createdBy":"system:${old}","state":"paused"}');
        INSERT INTO public.loop_ingress(id,json) VALUES ('input','{"id":"input","loopId":"l-system","owner":"system:${old}","kind":"conversation","enabled":true}');
        UPDATE public.monitors SET json=jsonb_set(json,'{destination}','{"type":"web","target":"${wRef}","audienceScopeId":"${old}"}') WHERE id='m-prj';
        INSERT INTO public.loop_items(id,json) VALUES ('i-open','{"id":"i-open","loopId":"l-prj","status":"ready"}');
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at) VALUES ('s-item','group','${old}','${itemRef}',${PAST}),('s-work','group','${old}','${workRef}',${PAST});
        INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,parent_session_id) VALUES ('s-child','group','${old}','agent:main:subagent:child',${PAST},'s-item');
      `);
      for (const badDest of [
        null,
        { type: "slack", target: "C_UNREL", audienceScopeId: "channel:C_UNREL" },
        { type: "web", target: oRef, audienceScopeId: oOld, project: { id: oPid, name: oPid } },
      ]) {
        if (badDest)
          await t.tx(`UPDATE public.loops SET json=jsonb_set(json,'{destination}','${js(badDest)}') WHERE id='l-prj'`);
        await assert.rejects(h.migrate(), refused);
        await t.assertSql(`SELECT scope_id FROM public.sessions WHERE tenant_id=$1 AND id='s-item' => ${old}`);
      }
      await t.tx(`
        UPDATE public.loops SET json=jsonb_set(json,'{destination}','{"type":"slack","target":"C_TRIG","audienceScopeId":"${old}"}') WHERE id='l-prj';
        INSERT INTO public.monitors(id,json) VALUES ('m-dead','{"id":"m-dead","ownerScopeId":"${old}","owner":"${A}","createdBy":"${A}","enabled":true,"processId":"pm2","command":"tail","threadRef":"${wRef}","cursor":0,"expiresAt":${PAST},"destination":{"type":"principal","target":"${B}","audienceScopeId":"${old}","project":{"id":"${pid}","name":"${pid}"}},"createdAt":${PAST}}');
      `);
      await h.migrate();
      await t.assertSql(
        `SELECT json->>'owner' FROM public.loop_ingress WHERE tenant_id=$1 AND id='input' => system:persona:${pid}`,
      );
      const grants = createPostgresGrantStore(h.appDb);
      await withTenant(t.tid, async () => {
        const sessions = createPostgresSessionStore(h.appDb);
        const item = await sessions.getOrCreateByThread(itemRef, "channel", "channel:C_TRIG");
        assert.deepEqual(
          [item.id, item.type, item.scopeId, item.personaId],
          ["s-item", "channel", "channel:C_TRIG", pid],
        );
        const work = await sessions.getOrCreateByThread(workRef, "channel", "channel:C_TRIG");
        assert.deepEqual([work.id, work.scopeId, work.personaId], ["s-work", "channel:C_TRIG", pid]);
        const child = await sessions.get("s-child");
        assert.deepEqual([child?.parentSessionId, child?.scopeId, child?.personaId], [item.id, item.scopeId, pid]);
        for (const id of ["c-slk", "c-web", "c-sys", "c-unrel-ch"]) {
          const home = (
            await t.col("SELECT json->>'ownerScopeId' FROM public.crons WHERE tenant_id=$1 AND id=$2", [id])
          )[0]!;
          const matches = await grants.find(ambientTenant(), {
            ownerScopeId: home,
            ref: encodeRef(cronRef(id)),
            granteeScopeIds: [personalScope(B)],
          });
          assert.equal(matches[0]?.permission, "write", id);
        }
      });
      await t.assertSql(
        `SELECT owner_scope_id FROM public.acl_grants WHERE tenant_id=$1 AND path='webhook:w-slk' => persona:${pid}`,
      );

      type Dst = { type: string; target: string; audienceScopeId?: string; project?: unknown };
      const dst = (type: string, target: string, audienceScopeId: string): Dst => ({ type, target, audienceScopeId });
      const cases: Array<[string, string, string, ScopeId, string, string, Dst?]> = [
        ["crons", "c-sys", "cron", `persona:${pid}`, `system:persona:${pid}`, A],
        ["crons", "c-bound", "cron", "channel:C_TRIG", A, B],
        ["crons", "c-web", "cron", `group:${wRef}`, A, A, dst("web", wRef, `group:${wRef}`)],
        ["crons", "c-slk", "cron", "channel:C_TRIG", A, A, dst("slack", "C_TRIG", "channel:C_TRIG")],
        ["crons", "c-prj", "cron", `persona:${pid}`, B, B],
        ["crons", "c-unrel-ch", "cron", `persona:${pid}`, B, B, dst("slack", "C_UNREL", "channel:C_UNREL")],
        ["crons", "c-other-web", "cron", `persona:${pid}`, B, B, dst("web", oRef, `group:${oRef}`)],
        ["crons", "c-unrel-grp", "cron", `persona:${pid}`, B, B, dst("group", "G_UNREL", "group:G_UNREL")],
        ["webhooks", "w-slk", "webhook", "channel:C_TRIG", A, A, dst("slack", "C_TRIG", "channel:C_TRIG")],
        ["webhooks", "w-prj", "webhook", `persona:${pid}`, `system:persona:${pid}`, A],
        [
          "webhooks",
          "w-unrel",
          "webhook",
          `persona:${pid}`,
          `system:persona:${pid}`,
          A,
          dst("slack", "C_UNREL", "channel:C_UNREL"),
        ],
        ["loops", "l-prj", "loop", "channel:C_TRIG", A, A, dst("slack", "C_TRIG", "channel:C_TRIG")],
        ["monitors", "m-prj", "monitor", `group:${wRef}`, A, A, dst("web", wRef, `group:${wRef}`)],
      ];
      const [maps, mem] = [createPostgresMapFactory(h.appDb), createPostgresMemoryService(h.appDb)];
      const kc = createKeychain({
        creds: maps.map<KeychainCredential>("keychain_credentials"),
        grants: maps.map<KeychainGrant>("keychain_grants"),
        asks: maps.map<KeychainAsk>("keychain_asks"),
        key: KC_KEY,
        lock: createPostgresAdvisoryLock(h.app),
      });
      const idSvc = createIdentityService(maps.map<DeactivationRecord>("deactivated_principals"), {
        externalMembers: maps.map<ExternalMember>("external_members"),
      });
      await withTenant(t.tid, async () => {
        const personas = createPersonaService({
          store: createPostgresPersonaStore(h.appDb),
          sessions: createPostgresSessionStore(h.appDb),
          orgScope: "org:acme",
          isActive: (p) => idSvc.isInternal(idSvc.classify(p)),
          memberOf: async () => [],
        });
        for (const [tbl, id, surface, expSc, expOw, expBy, expDest] of cases) {
          const rec = (await t.q(`SELECT json FROM public.${tbl} WHERE tenant_id=$1 AND id=$2`, [id]))[0]!.json as {
            ownerScopeId: ScopeId;
            owner: string;
            createdBy: string;
            destination?: Dst;
          };
          assert.deepEqual(
            [rec.ownerScopeId, rec.owner, rec.createdBy, rec.destination],
            [expSc, expOw, expBy, expDest],
            id,
          );
          let cap: TurnRequest | undefined;
          let enqueued: Dst | undefined;
          const seen = new Set<string>();
          const deps = {
            deliveries: {
              enqueue: async (d: { destination: Dst }) => ((enqueued = d.destination), { id: "d1", deduped: false }),
            } as never,
            idempotency: {
              once: async (k: string, fn: () => Promise<void>) =>
                seen.has(k) ? false : (seen.add(k), await fn(), true),
              committed: async (k: string) => seen.has(k),
            } as never,
            identity: idSvc,
            personas,
            run: async (r: TurnRequest) => ((cap = r), { status: "ok" as const, reply: "Done." }),
          };
          const out = await runTrigger(deps, {
            owner: rec.owner,
            ownerScopeId: rec.ownerScopeId,
            input: "chk",
            fireKey: `f:${id}`,
            surface,
            ...ownerPersona(rec.ownerScopeId),
            ...(rec.destination ? { destination: rec.destination as never } : {}),
          });
          assert.ok(!out.authzFailed && cap, id);
          const delivered = enqueued !== undefined;
          if (!rec.destination) assert.equal(delivered, false, id);
          else if (surface !== "monitor")
            assert.deepEqual(
              [enqueued?.type, enqueued?.target, enqueued?.audienceScopeId],
              [expDest!.type, expDest!.target, expDest!.audienceScopeId],
              id,
            );
          const convSc = conversationScope(cap.conversation, cap.actor.externalId);
          if (id === "c-prj")
            assert.deepEqual(
              [cap.actor.externalId, convSc, cap.personaId, rec.destination, delivered],
              [B, personalScope(B), pid, undefined, false],
            );
          const pSc = cap.personaId ? (`persona:${cap.personaId}` as ScopeId) : undefined;
          const gs = (
            await Promise.all(
              [convSc, ...(pSc ? [pSc] : [])].map((s) => kc.grantsForScope(s, { includePersonGrants: true })),
            )
          ).flat();
          const rSc = recallMemoryScopes(
            DEFAULT_MEMORY_POLICY,
            pSc && actsAsScope(cap.actor.externalId, pSc) ? pSc : convSc,
            pSc ? [pSc] : [],
          );
          const facts = (await Promise.all(rSc.map((s) => mem.facts!(s)))).flat();
          assert.ok(
            convSc !== personalScope(A) &&
              !gs.some((g) => g.credential.service === "alice_personal_bank") &&
              !rSc.includes(personalScope(A)) &&
              !facts.some((f) => f.text === "Alice private DM salary note"),
            id,
          );
        }
      });
      await maps.pool.close();
      await assertClean(h.owner, t.tid);
    } finally {
      await h.close();
    }
  });

  it("refuses active migrating automations with revoked or removed human owners or creators atomically", async () => {
    await withEnv(
      async (h) => {
        const [tClean, tBlk] = h.tenants.toSorted().map((id) => h.t(id)) as [TenantHandle, TenantHandle];
        const [rev, deact] = ["revoked@acme.test", "deact@acme.test"];
        const [bUid, dUid, revUid] = [foundingUserId(B), foundingUserId(D), foundingUserId(rev)];
        const [pAuto, pStale, oldAuto, oldStale] = ["p-auto", "p-stale", ps("p-auto"), ps("p-stale")];
        const wRef = `web:${A}:aroot`;
        const link = (channelId: string, channelName: string) => ({
          slackChannel: { channelId, channelName, linkedBy: A, linkedAt: PAST },
        });
        await tClean.tx(`
          ${userSql([[A]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false);
          INSERT INTO public.projects(id,json) VALUES ('p-clean','${projJ("p-clean", A, [A])}');
        `);
        await tBlk.tx(`
          ${userSql([[A, ["U01ALICE"]], [B, ["U01BOB"]], [C], [D], [rev, ["U01REV"], true], [deact, ["U01DEACT"]]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot,slack_id) VALUES
            ('acme','${A}','a','${A}','internal',false,'U01ALICE'),('acme','${B}','b','${B}','internal',false,'U01BOB'),
            ('acme','${C}','c','${C}','internal',false,'U01CAROL'),('acme','${D}','d','${D}','internal',false,'U01DAVE');
          INSERT INTO public.deactivated_principals(id,json) VALUES ('${deact}','{"principalId":"${deact}","source":"manual","at":${PAST}}');
          INSERT INTO public.directory_channels(org_id,channel_id,name,name_lc,is_private,is_external,roster_known,observed_at) VALUES
            ('acme','C_LINK','link','link',true,false,true,${PAST}),('acme','C_STALE','stale','stale',true,false,true,${PAST});
          INSERT INTO public.directory_channel_members(org_id,channel_id,principal_id) VALUES
            ('acme','C_LINK','${A}'),('acme','C_LINK','U01DAVE'),('acme','C_LINK','${rev}'),('acme','C_STALE','${A}');
          INSERT INTO public.projects(id,json) VALUES
            ('${pAuto}','${projJ(pAuto, A, [A, B, rev], link("C_LINK", "link"))}'),
            ('${pStale}','${projJ(pStale, A, [A], { ...link("C_STALE", "stale"), channelMemberIds: [A, C] })}');
          INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,fire_and_forget,surface) VALUES
            ('s-auto','group','${oldAuto}','${wRef}',${PAST},true,'web'),('s-stale','group','${oldStale}','web:${A}:stale',${PAST},true,'web');
          INSERT INTO public.items(session_id,seq,kind,author,text,hidden,body,created_at)
            VALUES ('s-stale',1,'UserMessage','${C}','Earlier message',false,'{"speakerId":"${C}"}',now());
          INSERT INTO public.webhooks(id,json) VALUES
            ('w-rev','{"id":"w-rev","ownerScopeId":"${oldAuto}","owner":"U01REV","createdBy":"U01REV","enabled":true,"action":"a","verification":{"scheme":"token","secret":"s1"},"createdAt":${PAST}}'),
            ('w-rem','{"id":"w-rem","ownerScopeId":"${oldStale}","owner":"${C}","createdBy":"${C}","enabled":true,"action":"a","verification":{"scheme":"token","secret":"s2"},"createdAt":${PAST}}'),
            ('w-dis','{"id":"w-dis","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":false,"action":"a","verification":{"scheme":"token","secret":"s3"},"createdAt":${PAST}}'),
            ('w-sys','{"id":"w-sys","ownerScopeId":"${oldAuto}","owner":"system:${oldAuto}","createdBy":"${rev}","enabled":true,"action":"a","verification":{"scheme":"token","secret":"s4"},"createdAt":${PAST}}'),
            ('w-chan','{"id":"w-chan","ownerScopeId":"${oldAuto}","owner":"${D}","createdBy":"${D}","enabled":true,"action":"a","verification":{"scheme":"token","secret":"s5"},"createdAt":${PAST}}');
          INSERT INTO public.loops(id,json) VALUES
            ('l-rev','{"id":"l-rev","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":true,"state":"enabled","name":"Rev","playbook":"p","successCondition":"ok","createdAt":${PAST}}'),
            ('l-paused-rev','{"id":"l-paused-rev","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":false,"state":"paused","name":"Paused","playbook":"p","successCondition":"ok","createdAt":${PAST}}'),
            ('l-quar-rev','{"id":"l-quar-rev","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":false,"state":"quarantined","name":"Quar","playbook":"p","successCondition":"ok","createdAt":${PAST}}'),
            ('l-arch-rem','{"id":"l-arch-rem","ownerScopeId":"${oldAuto}","owner":"${C}","createdBy":"${C}","enabled":false,"state":"archived","name":"Arch","playbook":"p","successCondition":"ok","createdAt":${PAST}}'),
            ('l-sys','{"id":"l-sys","ownerScopeId":"${oldAuto}","owner":"system:${oldAuto}","createdBy":"${rev}","enabled":true,"state":"enabled","name":"Sys","playbook":"p","successCondition":"ok","createdAt":${PAST}}'),
            ('l-ok','{"id":"l-ok","ownerScopeId":"${oldAuto}","owner":"${A}","createdBy":"${A}","enabled":true,"state":"enabled","name":"Ok","playbook":"p","successCondition":"ok","destination":{"type":"slack","target":"C_LINK","audienceScopeId":"${oldAuto}"},"createdAt":${PAST}}');
          INSERT INTO public.loop_items(id,json) VALUES ('li-open','{"id":"li-open","loopId":"l-rev","status":"ready"}');
          INSERT INTO public.monitors(id,json) VALUES
            ('m-rev','{"id":"m-rev","ownerScopeId":"${oldAuto}","owner":"U01DEACT","createdBy":"U01DEACT","enabled":true,"processId":"pm1","command":"tail","threadRef":"${wRef}","cursor":0,"expiresAt":${FUT},"destination":{"type":"principal","target":"${B}","audienceScopeId":"${oldAuto}"},"createdAt":${PAST}}'),
            ('m-dis','{"id":"m-dis","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":false,"processId":"pm2","command":"tail","threadRef":"${wRef}","cursor":0,"expiresAt":${FUT},"createdAt":${PAST}}');
          INSERT INTO public.crons(id,json) VALUES
            ('c-rev-creator','{"id":"c-rev-creator","ownerScopeId":"${oldAuto}","owner":"${A}","createdBy":"${revUid}","enabled":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}'),
            ('c-rev-owner','{"id":"c-rev-owner","ownerScopeId":"${oldAuto}","owner":"${C}","createdBy":"${B}","enabled":true,"schedule":{"firstFireAt":${FUT}},"action":"a","createdAt":${PAST}}'),
            ('c-bound-paused-rev','{"id":"c-bound-paused-rev","ownerScopeId":"${oldAuto}","owner":"system:${oldAuto}","createdBy":"${A}","loopId":"l-paused-rev","enabled":true,"schedule":{"everyMs":60000},"createdAt":${PAST}}'),
            ('c-bound-rem-owner','{"id":"c-bound-rem-owner","ownerScopeId":"${oldAuto}","owner":"${C}","createdBy":"${A}","loopId":"l-ok","enabled":true,"schedule":{"everyMs":60000},"createdAt":${PAST}}'),
            ('c-dis','{"id":"c-dis","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":false,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}'),
            ('c-arch','{"id":"c-arch","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":true,"archived":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}'),
            ('c-oneshot-done','{"id":"c-oneshot-done","ownerScopeId":"${oldAuto}","owner":"${rev}","createdBy":"${rev}","enabled":true,"schedule":{"firstFireAt":${PAST}},"lastFiredAt":${PAST},"action":"a","createdAt":${PAST}}'),
            ('c-sys','{"id":"c-sys","ownerScopeId":"${oldAuto}","owner":"system:${oldAuto}","createdBy":"${rev}","enabled":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}'),
            ('c-sys-bound','{"id":"c-sys-bound","ownerScopeId":"${oldAuto}","owner":"system:${oldAuto}","createdBy":"${rev}","loopId":"l-sys","enabled":true,"schedule":{"everyMs":60000},"createdAt":${PAST}}'),
            ('c-ok-bound','{"id":"c-ok-bound","ownerScopeId":"${oldAuto}","owner":"${A}","createdBy":"${rev}","loopId":"l-ok","enabled":true,"schedule":{"everyMs":60000},"createdAt":${PAST}}'),
            ('c-human-creator','{"id":"c-human-creator","ownerScopeId":"${oldAuto}","owner":"U01ALICE","createdBy":"${bUid}","enabled":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}'),
            ('c-chan-uuid','{"id":"c-chan-uuid","ownerScopeId":"${oldAuto}","owner":"${dUid.toUpperCase()}","createdBy":"U01DAVE","enabled":true,"schedule":{"everyMs":60000},"action":"a","createdAt":${PAST}}');
        `);
        const snapSpec = [
          "w | webhooks | id='w-rev'",
          "l | loops | id='l-rev'",
          "m | monitors | id='m-rev'",
          "c | crons | id='c-rev-creator'",
        ].join("\n");
        const before = await tBlk.hashes(snapSpec);
        const wantBlocked = [
          `${tBlk.tid}/${pAuto}/cron/c-bound-paused-rev`,
          `${tBlk.tid}/${pAuto}/cron/c-bound-rem-owner`,
          `${tBlk.tid}/${pAuto}/cron/c-rev-creator`,
          `${tBlk.tid}/${pAuto}/cron/c-rev-owner`,
          `${tBlk.tid}/${pAuto}/loop/l-rev`,
          `${tBlk.tid}/${pAuto}/monitor/m-rev`,
          `${tBlk.tid}/${pAuto}/webhook/w-rev`,
          `${tBlk.tid}/${pStale}/webhook/w-rem`,
        ];
        await assert.rejects(h.migrate(), {
          message: `Disable, archive, or transfer active project automations with revoked or removed human owners or creators before migrating (tenant/project/type/id): ${wantBlocked.join(", ")}`,
        });
        assert.deepEqual(await tBlk.hashes(snapSpec), before);
        await tClean.assertSql(
          "SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 1\nSELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true",
        );
        await tBlk.assertSql(
          "SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 2\nSELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT count(*) FROM public.audit_log WHERE tenant_id=$1 AND action LIKE 'project.migration.%' => 0",
        );

        await tBlk.tx(`
          UPDATE public.webhooks SET json = jsonb_set(json, '{enabled}', 'false'::jsonb) WHERE id IN ('w-rev', 'w-rem');
          UPDATE public.loops SET json = json || '{"state":"archived","enabled":false}'::jsonb WHERE id = 'l-rev';
          UPDATE public.monitors SET json = jsonb_set(json, '{enabled}', 'false'::jsonb) WHERE id = 'm-rev';
          UPDATE public.crons SET json = json || '{"enabled":false,"archived":true}'::jsonb WHERE id IN ('c-rev-creator', 'c-rev-owner', 'c-bound-paused-rev', 'c-bound-rem-owner');
        `);
        await h.migrate();
        await tClean.assertSql("SELECT id FROM public.personas WHERE tenant_id=$1 => p-clean");
        await tBlk.assertSql(
          "SELECT principal_id FROM public.participants WHERE tenant_id=$1 AND session_id='s-stale' => " + A,
        );
        await tBlk.assertSql(`
          SELECT id||':'||(json->>'ownerScopeId')||':'||(json->>'owner')||':'||coalesce(json->>'destination','none')||':'||(json->>'enabled') FROM public.crons WHERE tenant_id=$1 AND id IN ('c-sys','c-sys-bound','c-ok-bound','c-human-creator','c-chan-uuid') => c-chan-uuid:persona:${pAuto}:U01DAVE:none:true | c-human-creator:persona:${pAuto}:${bUid}:none:true | c-ok-bound:channel:C_LINK:${A}:none:true | c-sys-bound:persona:${pAuto}:system:persona:${pAuto}:none:true | c-sys:persona:${pAuto}:system:persona:${pAuto}:none:true
          SELECT id||':'||(json->>'ownerScopeId')||':'||(json->>'owner')||':'||(json->>'enabled') FROM public.webhooks WHERE tenant_id=$1 AND id IN ('w-sys','w-chan') => w-chan:persona:${pAuto}:system:persona:${pAuto}:true | w-sys:persona:${pAuto}:system:persona:${pAuto}:true
          SELECT id||':'||(json->>'ownerScopeId')||':'||(json->>'owner')||':'||(json->>'state') FROM public.loops WHERE tenant_id=$1 AND id IN ('l-sys','l-ok') => l-ok:channel:C_LINK:${A}:enabled | l-sys:persona:${pAuto}:system:persona:${pAuto}:enabled
        `);
        await assertClean(h.owner);
      },
      { tenants: 2 },
    );
  });

  it("refuses malformed access and lifecycle metadata without changing application data", async () => {
    const h = await mkEnv();
    const t = h.t(h.tenants[0]!);
    const id = "shape-project",
      scope = ps(id),
      project = JSON.parse(projJ(id, A, [A]));
    const record = swarm("sw", scope, []);
    const cases: Array<[string, string, string, Record<string, unknown>]> = [
      ["projects", id, "memberIds", { ...project, memberIds: null }],
      ["projects", id, "memberIds", { ...project, memberIds: [A, {}] }],
      ["projects", id, "memberIds", { ...project, memberIds: ["  "] }],
      ["projects", id, "slackChannel.channelId", { ...project, slackChannel: { channelId: null } }],
      ["deployments", "app", "defaultAudience", { ownerScopeId: scope, defaultAudience: null }],
      [
        "deployments",
        "app",
        "defaultAudience",
        { ownerScopeId: scope, defaultAudience: { sourceScopeId: scope, granteeScopeIds: [null] } },
      ],
      ["memory_registry", "org", "bindings", { schema: 3, brains: [], bindings: null }],
      ["memory_registry", "org", "bindings", { schema: 3, brains: [], bindings: [{ scope, brain: null }] }],
      ["swarms", "sw", "members", { ...record, members: null }],
      ["swarms", "sw", "messages.notifications", { ...record, messages: [{ notifications: null }] }],
      [
        "swarms",
        "sw",
        "messages.notifications",
        { ...record, messages: [{ notifications: { worker: { state: "queued" } } }] },
      ],
      ["skills", "skill", "approvals", { scopeId: scope, approvals: [{}] }],
      ["feature_flags", "flag", "enabledScopes", { enabledScopes: {} }],
    ];
    try {
      await t.kv("projects", id, project);
      for (const [table, row, field, json] of cases) {
        await t.kv(table, row, json);
        await assert.rejects(h.migrate(), (e: Error) =>
          [t.tid, row, `${table}.${field}`].every((piece) => e.message.includes(piece)),
        );
        await t.assertSql(
          `SELECT id FROM public.projects WHERE tenant_id=$1 => ${id}\nSELECT id FROM public.personas WHERE tenant_id=$1 =>\nSELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true`,
        );
        if (table === "projects") await t.kv(table, row, project);
        else await t.q(`DELETE FROM public.${table} WHERE tenant_id=$1 AND id=$2`, [row]);
      }
      await t.kv("deployments", "unrelated", { ownerScopeId: personalScope(A) });
      await h.migrate();
      await t.assertSql(`SELECT id FROM public.personas WHERE tenant_id=$1 => ${id}`);
    } finally {
      await h.close();
    }
  });

  it("isolates tenants, checks stale organizations and supports optional database tables", async () => {
    await withEnv(
      async (h) => {
        const [tA, tB, tIdle] = h.tenants.toSorted().map((id) => h.t(id)) as [TenantHandle, TenantHandle, TenantHandle];
        const sh = ps("shared-proj");
        await tA.tx(
          `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('org-real','${A}','a','${A}','internal',false); INSERT INTO public.projects(id,json) VALUES ('shared-proj','${projJ("shared-proj", A, [A], { orgId: "org-real", name: "Tenant A" })}'),('p-stale-e','${projJ("p-stale-e", A, [A], { orgId: "org-stale" })}'),('p-stale-a','${projJ("p-stale-a", A, [A], { orgId: "org-stale" })}'); INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by) VALUES ('${sh}','/a.txt','channel:C_A','read','${A}'); INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('f-st','${ps("p-stale-a")}','/k.txt','k.txt','text/plain',16,'inbound','${A}','${ps("p-stale-a")}',${PAST},${PAST});`,
        );
        await tB.tx(
          `INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('org-beta','bob-beta@acme.test','b','bob-beta@acme.test','internal',false); INSERT INTO public.projects(id,json) VALUES ('shared-proj','${projJ("shared-proj", "bob-beta@acme.test", ["bob-beta@acme.test"], { orgId: "org-beta", name: "Tenant B" })}'),('p-block','${projJ("p-block", "   ", ["bob-beta@acme.test"], { orgId: "org-beta" })}'); INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by) VALUES ('${sh}','/b.txt','channel:C_B','read','bob-beta@acme.test'); INSERT INTO public.file_artifacts(id,owner_scope_id,path,name,mimetype,size_bytes,direction,created_by,created_in_scope,created_at,updated_at) VALUES ('f-blk','${ps("p-block")}','/blk.txt','blk.txt','text/plain',16,'inbound','bob-beta@acme.test','${ps("p-block")}',${PAST},${PAST});`,
        );
        await tIdle.tx(
          "INSERT INTO public.acl_grants(owner_scope_id,path,grantee_scope_id,permission,granted_by) VALUES ('channel:C_IDLE','/i.txt','channel:C_OTHER','read','idle@acme.test')",
        );
        const [a0, b0, e0] = await Promise.all(
          [tA, tB, tIdle].map(async (x) =>
            Number((await x.col("SELECT v FROM public.acl_grants_version WHERE tenant_id=$1"))[0]),
          ),
        );
        await assert.rejects(h.migrate(), (e: Error) => e.message.includes(tB.tid) && e.message.includes("p-block"));
        await tA.assertSql(
          `SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 3\nSELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT (v = ${a0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1\nSELECT count(*) FROM public.audit_log WHERE tenant_id=$1 AND action LIKE 'project.migration.%' => 0\nSELECT to_regclass('public.project_bot_map') IS NULL WHERE $1::uuid IS NOT NULL => true`,
        );
        await tB.assertSql(
          `SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 2\nSELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT (v = ${b0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1`,
        );
        await tB.tx(
          "DELETE FROM public.file_artifacts WHERE tenant_id=public.qm_bound_tenant() AND id='f-blk'; DELETE FROM public.projects WHERE tenant_id=public.qm_bound_tenant() AND id='p-block';",
        );
        await h.migrate();
        await tA.assertSql(
          `SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 0\nSELECT id||'='||name FROM public.personas WHERE tenant_id=$1 => p-stale-a=p-stale-a | shared-proj=Tenant A\nSELECT owner_scope_id||'#'||path||'#'||grantee_scope_id FROM public.acl_grants WHERE tenant_id=$1 => persona:shared-proj#/a.txt#channel:C_A\nSELECT (v > ${a0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1\nSELECT (count(*) >= 1)::int FROM public.audit_log WHERE tenant_id=$1 AND (action LIKE '%org_id_mismatch%' OR detail LIKE '%org_id_mismatch%') => 1`,
        );
        await tB.assertSql(
          `SELECT count(*) FROM public.projects WHERE tenant_id=$1 => 0\nSELECT id||'='||name FROM public.personas WHERE tenant_id=$1 => shared-proj=Tenant B\nSELECT owner_scope_id||'#'||path||'#'||grantee_scope_id FROM public.acl_grants WHERE tenant_id=$1 => persona:shared-proj#/b.txt#channel:C_B\nSELECT (v > ${b0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1`,
        );
        await tIdle.assertSql(
          `SELECT count(*) FROM public.personas WHERE tenant_id=$1 => 0\nSELECT (v = ${e0})::int FROM public.acl_grants_version WHERE tenant_id=$1 => 1`,
        );
        await withTenant(tA.tid, async () => {
          assert.deepEqual(
            await h.app.q("SELECT project_id, bot_id, action FROM project_bot_map ORDER BY project_id"),
            [
              { project_id: "p-stale-a", bot_id: "p-stale-a", action: "create" },
              { project_id: "p-stale-e", bot_id: null, action: "skip" },
              { project_id: "shared-proj", bot_id: "shared-proj", action: "create" },
            ],
          );
        });
        await withTenant(tB.tid, async () => {
          assert.deepEqual(await h.app.q("SELECT project_id, bot_id, action FROM project_bot_map"), [
            { project_id: "shared-proj", bot_id: "shared-proj", action: "create" },
          ]);
        });
        await withTenant(tIdle.tid, async () => {
          assert.deepEqual(await h.app.q("SELECT project_id FROM project_bot_map"), []);
        });
        await assertClean(h.owner);
      },
      { tenants: 3 },
    );

    await withEnv(
      async (bare) => {
        const bt = bare.t(bare.tenants[0]!);
        await bt.assertSql(
          "SELECT to_regclass('public.memory_fact_vectors') IS NULL WHERE $1::uuid IS NOT NULL => true",
        );
        await bt.tx(
          `INSERT INTO public.projects(id,json) VALUES ('p-min','${projJ("p-min", "solo@acme.test", ["solo@acme.test"], { name: "Minimal" })}'),('p-pin','${projJ("p-pin", "solo@acme.test", ["solo@acme.test"])}'); INSERT INTO public.sessions(id,type,scope_id,thread_ref,created_at,fire_and_forget,surface) VALUES ('s-pin','group','${ps("p-pin")}','web:solo@acme.test:p1',${PAST},true,'web'); INSERT INTO public.pinned_sessions(scope_id,session_id,pinned_by) VALUES ('${ps("p-pin")}','s-pin','solo@acme.test');`,
        );
        await bare.migrate();
        await bt.assertSql(
          "SELECT name FROM public.personas WHERE tenant_id=$1 AND id='p-min' => Minimal\nSELECT scope_id||':'||session_id FROM public.pinned_sessions WHERE tenant_id=$1 => persona:p-pin:s-pin",
        );
        await assertClean(bare.owner, bt.tid);
      },
      { bare: true, vector: false },
    );

    if (await pgvectorAvailable(process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/postgres")) {
      const vec = await mkEnv({ bare: true, vector: true });
      const vt = vec.t(vec.tenants[0]!);
      try {
        const [aU, vs] = [foundingUserId(A), ps("p-vec")];
        await vt.tx(`
          ${userSql([[A]])}
          INSERT INTO public.directory_members(org_id,principal_id,display_name,display_name_lc,type,is_bot) VALUES ('acme','${A}','a','${A}','internal',false);
          INSERT INTO public.personas(id,name,description,instructions,created_by,created_at,updated_at) VALUES ('bot-vec','bot-vec','','','${aU}',now(),now());
          INSERT INTO public.persona_versions(persona_id,version,name,description,instructions,edited_by,edited_at) VALUES ('bot-vec',1,'bot-vec','','','${aU}',now());
          INSERT INTO public.persona_access(persona_id,grantee_scope_id,role,granted_by,granted_at,pinned) VALUES ('bot-vec','${personalScope(A)}','owner','${aU}',now(),false),('bot-vec','${vs}','read','${aU}',now(),true);
          INSERT INTO public.projects(id,json) VALUES ('p-vec','${projJ("p-vec", A, [A])}');
          INSERT INTO public.memory_facts(scope_id,text,sensitivity,sources,source_unknown,created_at,updated_at) VALUES ('persona:bot-vec','Shared vec','ordinary',ARRAY['persona:bot-vec'],false,${PAST},${PAST}),('${vs}','Shared vec','ordinary',ARRAY['${vs}'],false,${PAST},${PAST}),('${vs}','Unique vec','ordinary',ARRAY['${vs}'],false,${PAST},${PAST});
          INSERT INTO public.memory_fact_vectors(scope_id,model,fact_id,fact_hash,dimensions,embedding) SELECT scope_id,'e',id,text_hash,3,'[0.1,0.2,0.3]'::vector FROM public.memory_facts WHERE tenant_id=public.qm_bound_tenant();
        `);
        await vec.migrate();
        await vt.assertSql(
          `SELECT v.scope_id||':'||f.text FROM public.memory_fact_vectors v JOIN public.memory_facts f ON f.tenant_id=v.tenant_id AND f.id=v.fact_id WHERE v.tenant_id=$1 => persona:bot-vec:Shared vec | persona:bot-vec:Unique vec`,
        );
        await assertClean(vec.owner, vt.tid);
      } finally {
        await vec.close();
      }
    }
  });
});
