import { test } from "node:test";
import assert from "node:assert/strict";
import { createPostgresGrantStore } from "../../src/acl/postgres-grant-store.ts";
import { createPostgresTeamStore } from "../../src/teams/teams.ts";
import { scopeId } from "../../src/types.ts";
import { testDatabaseUrl } from "../support/test-database.ts";
import { testTenant as tenant } from "../support/test-tenant.ts";

const org = scopeId("org", "default-org");
const owner = scopeId("personal", "U1");
const team = scopeId("team", "finance");

test("invariant: removing a team removes what was shared with that team", async () => {
  const url = testDatabaseUrl();
  const teams = createPostgresTeamStore(url, { enabled: async () => true }, org);
  const grants = createPostgresGrantStore(url);

  await teams.apply(tenant, { id: "finance", addMembers: ["ann@x.com"] }, "admin");
  await grants.put(tenant, {
    ownerScopeId: owner,
    ref: "skill:budget-review",
    granteeScopeId: team,
    permission: "write",
    grantedBy: "U1",
  });
  await teams.apply(tenant, { id: "finance", remove: true }, "admin");
  await teams.apply(tenant, { id: "finance", addMembers: ["mallory@x.com"] }, "admin");

  assert.equal(await teams.isMember(tenant, "mallory@x.com", "finance"), true);
  const inherited = await grants.find(tenant, { granteeScopeIds: [team] });
  assert.deepEqual(inherited, [], "the recreated team inherited the old team's grants");
});
