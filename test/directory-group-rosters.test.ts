import { testTenant } from "./support/test-tenant.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";
import { withTenant, withoutTenant } from "../src/tenants/context.ts";

describeTwoTenants("group observations", (db) => {
  test("the same group ID keeps independent rosters and timestamps without row security", async () => {
    const store = createPostgresDirectoryStore(db.ownerDatabaseUrl);
    const a = withTenant(db.tenants[0], (t) => t);
    const b = withTenant(db.tenants[1], (t) => t);
    await withoutTenant(async () => {
      assert.equal(await store.upsertGroup(a, "G1", ["A"], "slack", 200), true);
      assert.equal(await store.upsertGroup(b, "G1", ["B"], "slack", 100), true);
      assert.equal(await store.upsertGroup(a, "G1", undefined, "slack", 300), true);
    });
    const reader = createPostgresDirectoryStore(db.appDatabaseUrl);
    assert.equal(await withTenant(a.id, () => reader.groupMember("G1", "A")), false);
    assert.equal(await withTenant(b.id, () => reader.groupMember("G1", "B")), true);
    assert.equal(await withTenant(b.id, () => reader.groupMember("G1", "A")), false);
  });
});

test("group rosters come back in one read with Slack photos, skipping unknown groups", async () => {
  const store = createPostgresDirectoryStore(testDatabaseUrl());
  await store.replace(testTenant, [
    {
      principalId: "U_ALICE",
      displayName: "alice",
      type: "internal",
      slackId: "U_ALICE",
      avatarUrl: "https://a.example.com/alice.png",
    },
    { principalId: "U_BOB", displayName: "bob", type: "internal", slackId: "U_BOB" },
    { principalId: "U_SAM", displayName: "sam", type: "internal", slackId: "U_SAM" },
  ]);
  await store.upsertGroup(testTenant, "G1", ["U_ALICE", "U_BOB", "U_SAM"], "slack");
  await store.upsertGroup(testTenant, "G2", ["U_BOB", "U_SAM"], "slack");

  const rosters = await store.groupRosters(["G1", "G2", "G_UNKNOWN"]);

  assert.deepEqual(
    rosters.get("G1")?.map((m) => [m.principalId, m.avatarUrl]),
    [
      ["U_ALICE", "https://a.example.com/alice.png"],
      ["U_BOB", undefined],
      ["U_SAM", undefined],
    ],
  );
  assert.deepEqual(
    rosters.get("G2")?.map((m) => m.principalId),
    ["U_BOB", "U_SAM"],
  );
  assert.equal(rosters.has("G_UNKNOWN"), false);
  assert.equal((await store.groupRosters([])).size, 0);
});
