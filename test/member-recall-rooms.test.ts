import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { orgId as configOrgId } from "../src/config.ts";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { withSignInMembers } from "../src/directory/sign-in-members.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { projectScopeId } from "../src/projects/project-store.ts";
import { withoutTenant, withTenant, type Tenant } from "../src/tenants/context.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { APP_ROLE, appUrl, ownerUrl } from "./support/test-tenant.ts";

async function countStatements<T>(fn: () => Promise<T>): Promise<{ value: T; statements: number }> {
  const proto = pg.Client.prototype as { query: (...args: unknown[]) => unknown };
  const orig = proto.query;
  let statements = 0;
  proto.query = function wrapped(...args: unknown[]) {
    const t = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? "");
    if (!/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config\()/.test(t)) statements++;
    return orig.apply(this, args);
  };
  try {
    return { value: await fn(), statements };
  } finally {
    proto.query = orig;
  }
}

test("memberRecallRooms snapshots rooms, aliases, guards, projects, and cross-tenant owner/RLS in one statement", async () => {
  const [base, org, tA, tB] = [testDatabaseUrl(), configOrgId(), randomUUID(), randomUUID()];
  const [ownerConn, appConn] = [ownerUrl(base).toString(), appUrl(base)];
  const [ownerRaw, appRaw] = [createPgPool(ownerConn), createPgPool(appConn)];
  const [tokA, tokB] = [withTenant(tA, (t) => t), withTenant(tB, (t) => t)];
  const [aP, orgScope, inactive] = [personalScope("alice@a"), scopeId("org", org), new Set(["dead@a", "off@a"])];
  const classify = (id: string) => ({
    id,
    type: inactive.has(id.toLowerCase()) ? ("guest" as const) : ("internal" as const),
  });
  const wrap = (url: string) =>
    withSignInMembers(createPostgresDirectoryStore(url), {
      identity: { classify, listExternalMembers: async () => [] },
    });
  const [ownerStore, appStore] = [wrap(ownerConn), wrap(appConn)];
  const seed = (tok: Tenant, sql: string) => appRaw.forTenant(tok).transaction((c) => c.query(sql));

  try {
    const [[idx], [oRole], [aRole]] = await Promise.all([
      ownerRaw.q("SELECT indexdef FROM pg_indexes WHERE indexname='directory_channel_members_principal'"),
      ownerRaw.q("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user"),
      appRaw.q("SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user"),
    ]);
    assert.match(String(idx?.indexdef ?? ""), /\(org_id, principal_id, channel_id\)/);
    assert.equal(oRole?.rolsuper === true || oRole?.rolbypassrls === true, true);
    assert.deepEqual(aRole, { name: APP_ROLE, rolsuper: false, rolbypassrls: false });
    await ownerRaw.q("INSERT INTO tenants(id) VALUES($1),($2)", [tA, tB]);

    await withoutTenant(async () => {
      await seed(
        tokA,
        `INSERT INTO directory_members(org_id,principal_id,display_name,display_name_lc,type,slack_id,is_bot) VALUES ('${org}','alice@a','A','a','internal','U-A',FALSE),('${org}','u-a','LC','lc','internal','U-O',FALSE),('${org}','bot@a','B','b','internal',NULL,TRUE);
INSERT INTO directory_channels(org_id,channel_id,name,name_lc,is_private,roster_known) VALUES ('${org}','C-Sh','a-sh','a-sh',TRUE,TRUE),('${org}','D-Bad','dm','dm',TRUE,TRUE),('${org}','C-Dm','dmst','dmst',TRUE,TRUE),('${org}','C-Lc','lc','lc',TRUE,TRUE),('${org}','G-Sh','a-grp','a-grp',TRUE,FALSE);
INSERT INTO directory_channel_members(org_id,channel_id,principal_id) VALUES ('${org}','C-Sh','U-A'),('${org}','D-Bad','U-A'),('${org}','C-Dm','U-A'),('${org}','C-Lc','u-a');
INSERT INTO directory_groups(org_id,group_id,surface,roster_known) VALUES ('${org}','G-Sh','slack',TRUE),('${org}','C-Dm','partner-chat',TRUE),('${org}','G-PcDm','partner-chat',TRUE),('${org}','D-Grp','slack',TRUE),('${org}','web-project-x','slack',TRUE);
INSERT INTO directory_group_members(org_id,group_id,principal_id) VALUES ('${org}','G-Sh','U-A'),('${org}','C-Dm','alice@a'),('${org}','G-PcDm','alice@a'),('${org}','D-Grp','U-A'),('${org}','web-project-x','U-A');
INSERT INTO channel_state(org_id,container,kind,updated_at,surface,account) VALUES ('${org}','C-Dm','dm',1,'slack',''),('${org}','G-PcDm','dm',1,'partner-chat','');
INSERT INTO projects(id,json) VALUES ('p-sh','{"id":"p-sh","orgId":"${org}","name":"Proj A","ownerId":"o@a","memberIds":["alice@a"]}'::jsonb),('p-ch','{"id":"p-ch","orgId":"${org}","name":"Sync A","ownerId":"o@a","memberIds":["o@a"],"channelMemberIds":["U-A"]}'::jsonb),('p-dead','{"id":"p-dead","orgId":"${org}","name":"Dead","ownerId":"dead@a","memberIds":["alice@a"]}'::jsonb);
INSERT INTO sessions(id,type,scope_id,thread_ref,created_at,spawn_meta) VALUES ('s-sh','dm','${aP}','dm:a',1,NULL),('s-ch','channel','channel:C-Sh','ch:1',1,NULL),('s-bot','dm','${aP}','dm:b',1,'{"botActor":true}');
INSERT INTO participants(session_id,principal_id) VALUES ('s-sh','U-A');`,
      );
      await seed(
        tokB,
        `INSERT INTO directory_members(org_id,principal_id,display_name,display_name_lc,type,slack_id,is_bot) VALUES ('${org}','alice@a','B','b','guest','U-A',TRUE),('${org}','carol@a','C','c','internal','U-C',FALSE);
INSERT INTO directory_channels(org_id,channel_id,name,name_lc,is_private,roster_known) VALUES ('${org}','C-Sh','b-sh','b-sh',TRUE,TRUE),('${org}','C-B','only-b','only-b',TRUE,TRUE),('${org}','G-Sh','b-grp','b-grp',TRUE,FALSE);
INSERT INTO directory_channel_members(org_id,channel_id,principal_id) VALUES ('${org}','C-Sh','U-A'),('${org}','C-B','U-C');
INSERT INTO channel_state(org_id,container,kind,updated_at,surface,account) VALUES ('${org}','C-Sh','dm',9,'slack',''),('${org}','G-Sh','dm',9,'slack','');
INSERT INTO projects(id,json) VALUES ('p-sh','{"id":"p-sh","orgId":"${org}","name":"Proj B","ownerId":"o@a","memberIds":["alice@a"]}'::jsonb),('p-b','{"id":"p-b","orgId":"${org}","name":"Only B","ownerId":"o@a","memberIds":["carol@a"]}'::jsonb);
INSERT INTO sharing_postures(id,json) VALUES ('${aP}','{"posture":"isolated"}'::jsonb),('${orgScope}','{"posture":"isolated"}'::jsonb),('channel:C-Sh','{"posture":"isolated"}'::jsonb);
INSERT INTO sessions(id,type,scope_id,thread_ref,created_at,spawn_meta) VALUES ('s-sh','channel','channel:C-B','ch:b',1,'{"botActor":true}');
INSERT INTO participants(session_id,principal_id) VALUES ('s-sh','stranger@a');
INSERT INTO session_shares(id,json) VALUES ('sh-b','{"sessionId":"s-sh"}'::jsonb);`,
      );

      const [dup] = await ownerRaw.q(
        "SELECT count(*)::int AS n FROM directory_channel_members WHERE org_id=$1 AND channel_id='C-Sh' AND principal_id='U-A'",
        [org],
      );
      assert.equal(dup?.n, 2);
      const expA = new Map([
        ["channel:C-Sh", { label: "#a-sh", container: "C-Sh" }],
        ["group:C-Dm", { label: "group:C-Dm" }],
        ["group:G-Sh", { label: "a-grp", container: "G-Sh" }],
        [projectScopeId("p-ch"), { label: "Sync A (web project)" }],
        [projectScopeId("p-sh"), { label: "Proj A (web project)" }],
      ]);
      const refused: [string, string?][] = [
        ["bot@a"],
        ["off@a"],
        [" "],
        ["alice@a", " "],
        ["alice@a", "s-ch"],
        ["alice@a", "s-bot"],
      ];
      for (const s of [ownerStore, appStore]) {
        const a = await countStatements(() => s.memberRecallRooms!(tokA, "Alice@A", "s-sh"));
        assert.deepEqual([a.statements, a.value], [1, expA]);
        assert.equal((await s.memberRecallRooms!(tokA, "U-A")).has("channel:C-Lc"), false);
        assert.equal((await s.memberRecallRooms!(tokB, "alice@a")).size, 0);
        assert.equal((await withTenant(tB, (t) => s.memberRecallRooms!(t, "carol@a"))).size, 0);
        for (const [actor, sid] of refused) assert.equal((await s.memberRecallRooms!(tokA, actor, sid)).size, 0);
        await assert.rejects(() => withTenant(tB, () => s.memberRecallRooms!(tokA, "alice@a")), /explicit token/);
        await assert.rejects(() => s.memberRecallRooms!({ id: tA } as unknown as Tenant, "alice@a"), /minted only/);
      }

      const links = {
        canonical: (k: string) => (k === "alice@a" ? "oidc|a" : undefined),
        aliases: (k: string) => (k === "oidc|a" ? ["alice@a"] : []),
        userId: () => undefined,
        claim: () => {},
      };
      installPrincipalLinks(links);
      try {
        assert.equal((await appStore.memberRecallRooms!(tokA, "oidc|a")).has("channel:C-Sh"), true);
      } finally {
        installPrincipalLinks(null);
      }

      await appRaw.forTenant(tokB).q("DELETE FROM sharing_postures WHERE id=$1", [orgScope]);
      const expB = new Map([
        ["channel:C-B", { label: "#only-b", container: "C-B" }],
        [projectScopeId("p-b"), { label: "Only B (web project)" }],
      ]);
      for (const s of [ownerStore, appStore]) assert.deepEqual(await s.memberRecallRooms!(tokB, "carol@a"), expB);
      await seed(tokA, "INSERT INTO participants(session_id,principal_id) VALUES('s-sh','u-a')");
      assert.equal((await appStore.memberRecallRooms!(tokA, "alice@a", "s-sh")).size, 0);
      await seed(
        tokA,
        `DELETE FROM participants WHERE session_id='s-sh' AND principal_id='u-a'; INSERT INTO session_shares(id,json) VALUES('sh-a','{"sessionId":"s-sh"}'::jsonb); INSERT INTO sharing_postures(id,json) VALUES('channel:C-Sh','{"posture":"isolated"}'::jsonb);`,
      );
      assert.equal((await appStore.memberRecallRooms!(tokA, "alice@a", "s-sh")).size, 0);
      assert.equal((await appStore.memberRecallRooms!(tokA, "alice@a")).has("channel:C-Sh"), false);
    });
  } finally {
    await Promise.all([appRaw.close(), ownerRaw.close()]);
  }
});
