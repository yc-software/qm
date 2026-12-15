import assert from "node:assert/strict";
import test from "node:test";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { personalScope } from "../src/types.ts";

test("re-granting the same access records the latest granter (Postgres store)", async () => {
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), { manages: async () => true });
  const grant = {
    ownerScopeId: "org:default-org",
    granteeScopeId: personalScope("alice"),
    permission: "read",
  } as const;
  const ref = "service-cred:regrant";
  await acl.grant(tenant, { ...grant, ref, grantedBy: "first-admin" });
  await acl.grant(tenant, { ...grant, ref, grantedBy: "second-admin" });
  assert.deepEqual(
    (await acl.grantsFor(tenant, grant.ownerScopeId, ref)).map((g) => g.grantedBy),
    ["second-admin"],
  );
});
