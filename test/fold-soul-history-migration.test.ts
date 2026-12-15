import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { testBareDatabaseUrl } from "./support/test-database.ts";
import { ownerUrl, seedTestTenant, TEST_TENANT } from "./support/test-tenant.ts";

const MIGRATION = readFileSync(new URL("../db/migrations/0049-fold-soul-history.sql", import.meta.url), "utf8");

test("0049 folds old soul_history rows and the current revision into each SOUL row's embedded history", async () => {
  const url = ownerUrl(testBareDatabaseUrl()).toString();
  await seedTestTenant(url);
  const owner = createPgPool(url);
  const put = (table: string, id: string, json: object) =>
    owner.q(`INSERT INTO ${table}(tenant_id, id, json) VALUES ($1, $2, $3)`, [TEST_TENANT, id, json]);
  const rev = (scope: string, version: number, content: string, extra = {}) => ({
    scopeId: scope,
    content,
    version,
    updatedAt: version * 10,
    ...extra,
  });
  const history = async (id: string) =>
    (await owner.q("SELECT json->'history' AS h FROM soul_configs WHERE id = $1", [id]))[0]!.h;
  const version = async () =>
    (
      await owner.q("SELECT v FROM durable_map_versions WHERE tbl = 'soul_configs' AND tenant_id = $1", [TEST_TENANT])
    )[0]?.v;
  try {
    await put("soul_configs", "channel:A", rev("channel:A", 3, "a3", { updatedBy: "alice" }));
    await put("soul_history", "channel:A:1", rev("channel:A", 1, "a1"));
    await put("soul_history", "channel:A:2", rev("channel:A", 2, "a2", { updatedBy: "bob" }));
    await put("soul_configs", "channel:B", {
      ...rev("channel:B", 5, "b5"),
      history: [rev("channel:B", 5, "b5"), rev("channel:B", 4, "b4")],
    });
    await put("soul_history", "channel:B:5", rev("channel:B", 5, "stale b5"));
    await put("soul_history", "channel:B:3", rev("channel:B", 3, "b3"));
    await put("soul_configs", "channel:C", { scopeId: "channel:C", content: "c1", version: 1 });
    await owner.q(MIGRATION);

    assert.deepEqual(await history("channel:A"), [
      rev("channel:A", 3, "a3", { updatedBy: "alice" }),
      rev("channel:A", 2, "a2", { updatedBy: "bob" }),
      rev("channel:A", 1, "a1"),
    ]);
    assert.deepEqual(await history("channel:B"), [
      rev("channel:B", 5, "b5"),
      rev("channel:B", 4, "b4"),
      rev("channel:B", 3, "b3"),
    ]);
    assert.deepEqual(await history("channel:C"), [{ scopeId: "channel:C", content: "c1", version: 1, updatedAt: 0 }]);
    const folded = await version();
    assert.ok(folded);
    await owner.q(MIGRATION);
    assert.equal(await version(), folded, "a second run finds nothing left to fold");
  } finally {
    await owner.close();
  }
});
