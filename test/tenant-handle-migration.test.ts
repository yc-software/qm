import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { testBareDatabaseUrl } from "./support/test-database.ts";
import { ownerUrl, seedTestTenant, TEST_TENANT } from "./support/test-tenant.ts";

const MIGRATION = readFileSync(new URL("../db/migrations/0041-tenant-handle-only.sql", import.meta.url), "utf8");

test("0041 gives every workspace a handle from its org slug, else its brand, and leaves a lone workspace alone", async () => {
  const url = ownerUrl(testBareDatabaseUrl()).toString();
  await seedTestTenant(url);
  const owner = createPgPool(url);
  const handles = async () =>
    Object.fromEntries(
      (await owner.q("SELECT id::text, settings->>'handle' AS handle FROM tenants")).map((r) => [r.id, r.handle]),
    );
  try {
    await owner.q(`UPDATE tenants SET settings = '{"brandName":"Solo"}' WHERE id = $1`, [TEST_TENANT]);
    await owner.q(MIGRATION);
    assert.deepEqual(await handles(), { [TEST_TENANT]: null });
    const id = randomUUID;
    const [moved, branded, clash, reserved, kept, bare, long] = [id(), id(), id(), id(), id(), id(), id()];
    await owner.q(
      `INSERT INTO tenants(id, settings, created_at) VALUES
         ($1, '{"brandName":"Nitro Duck"}', now() - interval '1 day'),
         ($2, '{"orgSlug":"nitro-duck","brandName":"Other"}', now()),
         ($3, '{"brandName":"Kept Co"}', now()),
         ($4, '{"orgSlug":"admin"}', now()),
         ($5, '{"handle":"kept-co","orgSlug":"ignored"}', now()),
         ($6, '{}', now()),
         ($7, '{"brandName":"${"x".repeat(70)}"}', now())`,
      [branded, moved, clash, reserved, kept, bare, long],
    );
    await owner.q(`INSERT INTO deployments(tenant_id, id, json) VALUES ($1, 'd', '{"name":"dashboard"}')`, [long]);
    await owner.q(MIGRATION);
    assert.deepEqual(await handles(), {
      [TEST_TENANT]: "solo",
      [moved]: "nitro-duck",
      [branded]: "nitro-duck-2",
      [clash]: "kept-co-2",
      [reserved]: "admin-2",
      [kept]: "kept-co",
      [bare]: "workspace",
      [long]: "x".repeat(53),
    });
    assert.deepEqual(await owner.q("SELECT label FROM app_hosts WHERE tenant = $1", [long]), [
      { label: `${"x".repeat(53)}-dashboard` },
    ]);
  } finally {
    await owner.close();
  }
});
