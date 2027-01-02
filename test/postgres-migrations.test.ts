import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import {
  applyPgMigrations,
  createPgPool,
  definePgMigration,
  migrateDatabase,
  PG_MIGRATIONS_TABLE,
} from "../src/persistence/pg-pool.ts";
import { settle } from "./support/settle.ts";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { withTenant } from "../src/tenants/context.ts";
import { twoTenants } from "./support/two-tenants.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const databaseUrl = testDatabaseUrl();

function names(): { id: string; table: string } {
  const suffix = randomUUID().replaceAll("-", "");
  return { id: `test/integration/${suffix}/0001`, table: `migration_test_${suffix}` };
}

test("concurrent index migrations adopt prebuilt indexes and serialize retries", async () => {
  const a = new pg.Pool({ connectionString: databaseUrl });
  const b = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${table}(value)`],
  });
  try {
    await a.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
    await a.query(`CREATE INDEX CONCURRENTLY ${index} ON ${table}(value)`);
    const original = await a.query("SELECT to_regclass($1)::oid AS oid", [index]);
    await Promise.all([applyPgMigrations(a, [migration]), applyPgMigrations(b, [migration])]);
    const adopted = await a.query("SELECT to_regclass($1)::oid AS oid", [index]);
    assert.deepEqual(adopted.rows, original.rows);
    const ledger = await a.query(`SELECT checksum FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.deepEqual(ledger.rows, [{ checksum: migration.checksum }]);
  } finally {
    await a.query(`DROP TABLE IF EXISTS ${table}`);
    await a.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await Promise.all([a.end(), b.end()]);
  }
});

test("failed concurrent index builds are unrecorded and rebuild invalid indexes on retry", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${table}(value)`],
  });
  try {
    await pool.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
    await pool.query(`INSERT INTO ${table} VALUES (1), (1)`);
    await assert.rejects(applyPgMigrations(pool, [migration]), /could not create unique index/);
    const failed = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [index]);
    assert.deepEqual(failed.rows, [{ indisvalid: false }]);
    assert.equal((await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id])).rowCount, 0);
    await pool.query(`DELETE FROM ${table}`);
    await pool.query(`INSERT INTO ${table} VALUES (1), (2)`);
    await applyPgMigrations(pool, [migration]);
    const repaired = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [index]);
    assert.deepEqual(repaired.rows, [{ indisvalid: true }]);
    assert.equal((await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id])).rowCount, 1);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("concurrent index migrations reject mixed transactional statements before execution", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await assert.rejects(
      applyPgMigrations(pool, [
        definePgMigration({
          id,
          statements: [
            `CREATE TABLE ${table}(value INT)`,
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${table}_idx ON ${table}(value)`,
          ],
        }),
      ]),
      /must contain only concurrent indexes/,
    );
    assert.equal((await pool.query("SELECT to_regclass($1) AS name", [table])).rows[0].name, null);
  } finally {
    await pool.end();
  }
});

test("concurrent index retry resolves indexes in the target table schema", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const schema = `s_${table}`;
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${schema}.events(value)`],
  });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE ${schema}.events(value INT)`);
    await pool.query(`CREATE TABLE ${table}(value INT)`);
    await pool.query(`CREATE INDEX ${index} ON ${table}(value)`);
    const original = await pool.query("SELECT to_regclass($1)::oid AS oid", [index]);
    await pool.query(`INSERT INTO ${schema}.events VALUES (1), (1)`);
    await assert.rejects(applyPgMigrations(pool, [migration]), /could not create unique index/);
    await pool.query(`DELETE FROM ${schema}.events`);
    await applyPgMigrations(pool, [migration]);
    assert.deepEqual((await pool.query("SELECT to_regclass($1)::oid AS oid", [index])).rows, original.rows);
    const repaired = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [
      `${schema}.${index}`,
    ]);
    assert.deepEqual(repaired.rows, [{ indisvalid: true }]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id]);
    await pool.end();
  }
});

test("concurrent migrators apply one version exactly once", async () => {
  const a = new pg.Pool({ connectionString: databaseUrl });
  const b = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const migration = definePgMigration({
    id,
    statements: [`CREATE TABLE ${table}(value INT NOT NULL)`, `INSERT INTO ${table}(value) VALUES (1)`],
  });
  try {
    await Promise.all([applyPgMigrations(a, [migration]), applyPgMigrations(b, [migration])]);
    const rows = await a.query(`SELECT value FROM ${table}`);
    assert.deepEqual(rows.rows, [{ value: 1 }]);
    const applied = await a.query(`SELECT checksum FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.equal(applied.rows[0]?.checksum, migration.checksum);
  } finally {
    await a.query(`DROP TABLE IF EXISTS ${table}`);
    await a.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await Promise.all([a.end(), b.end()]);
  }
});

test("an applied migration rejects checksum drift", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await applyPgMigrations(pool, [
      definePgMigration({ id, statements: [`CREATE TABLE ${table}(value INT NOT NULL)`] }),
    ]);
    await assert.rejects(
      applyPgMigrations(pool, [definePgMigration({ id, statements: [`CREATE TABLE ${table}(value TEXT NOT NULL)`] })]),
      /checksum mismatch/,
    );
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("a failed migration rolls back and is not recorded", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await assert.rejects(
      applyPgMigrations(pool, [
        definePgMigration({
          id,
          statements: [`CREATE TABLE ${table}(value INT NOT NULL)`, `INSERT INTO missing_${table} VALUES (1)`],
        }),
      ]),
    );
    const tableState = await pool.query("SELECT to_regclass($1) AS name", [table]);
    assert.equal(tableState.rows[0]?.name, null);
    const applied = await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.equal(applied.rowCount, 0);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("waiting for the qm:schema-migrations lock does not deadlock a concurrent index build", async () => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const holder = new pg.Client({ connectionString: databaseUrl });
  const { id, table } = names();
  const store = createPgPool(databaseUrl);
  await holder.connect();
  try {
    await admin.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
    await admin.query(`INSERT INTO ${table}(value) VALUES (1)`);
    const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await holder.query("SELECT pg_advisory_lock(hashtext($1))", ["qm:schema-migrations"]);
    const ready = migrateDatabase(databaseUrl);
    let startFailure: unknown;
    ready.catch((error: unknown) => {
      startFailure = error;
    });
    let waiting = 0;
    await settle(async () => {
      const waiters = await admin.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid NOT IN (pg_backend_pid(), $1) AND query LIKE '%advisory_lock(hashtext(%'",
        [holderPid],
      );
      waiting = waiters.rowCount ?? 0;
      return waiting > 0;
    });
    assert.ok(waiting, `the store never waited for the schema lock${startFailure ? `: ${String(startFailure)}` : ""}`);
    try {
      await holder.query(`CREATE INDEX CONCURRENTLY ${table}_idx ON ${table}(value)`);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", ["qm:schema-migrations"]);
    }
    await ready;
    assert.deepEqual(await store.q(`SELECT value FROM ${table}`), [{ value: 1 }]);
  } finally {
    await holder.end();
    await store.close();
    await admin.query(`DROP TABLE IF EXISTS ${table}`);
    await admin.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await admin.end();
  }
});

test("a migration recorded by an earlier step's SQL in the same run is not applied again", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const sibling = definePgMigration({ id: `${id}/b`, statements: [`INSERT INTO ${table}(value) VALUES (2)`] });
  const recorder = definePgMigration({
    id: `${id}/a`,
    statements: [
      `CREATE TABLE ${table}(value INT)`,
      `INSERT INTO ${PG_MIGRATIONS_TABLE}(id, checksum) VALUES ('${sibling.id}', '${sibling.checksum}')`,
    ],
  });
  try {
    await applyPgMigrations(pool, [recorder, sibling]);
    assert.deepEqual((await pool.query(`SELECT value FROM ${table}`)).rows, []);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id LIKE $1`, [`${id}/%`]);
    await pool.end();
  }
});

test("a migration that replaces earlier ones is recorded without running once all of them are applied", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const created = definePgMigration({ id: `${id}/a`, statements: [`CREATE TABLE ${table}(value INT)`] });
  const filled = definePgMigration({ id: `${id}/b`, statements: [`INSERT INTO ${table}(value) VALUES (1)`] });
  const baseline = definePgMigration({
    id: `${id}/baseline`,
    statements: [`CREATE TABLE ${table}(value INT)`],
    replaces: [created.id, filled.id],
  });
  try {
    await applyPgMigrations(pool, [created]);
    await assert.rejects(applyPgMigrations(pool, [baseline]), /missing 1 of them \(.*\/b\)/);
    await applyPgMigrations(pool, [filled, baseline]);
    assert.deepEqual((await pool.query(`SELECT value FROM ${table}`)).rows, [{ value: 1 }]);
    const ledger = await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [baseline.id]);
    assert.equal(ledger.rowCount, 1);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id LIKE $1`, [`${id}/%`]);
    await pool.end();
  }
});

test("migrated schema creates tenant-isolated render_sandbox_namespace and e2b_deploy_bodies maps", async (t) => {
  const db = await twoTenants();
  t.after(() => db.close());
  const [first, second] = db.tenants;
  for (const table of ["render_sandbox_namespace", "e2b_deploy_bodies"]) {
    const map = createPostgresMap<{ id: string }>(db.app, table);
    await withTenant(first, () => map.putIfAbsent("singleton", { id: `${table}-a` }));
    assert.deepEqual(await withTenant(first, () => map.get("singleton")), { id: `${table}-a` });
    assert.equal(await withTenant(second, () => map.get("singleton")), null);
  }
});

test("migration 0073 refuses unmigrated Render apps, then drops render_app_storage", async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const tenantId = (await pool.query<{ id: string }>("SELECT id FROM tenants LIMIT 1")).rows[0]!.id;
  const legacyId = `legacy-${randomUUID()}`;
  const sandboxId = `sandbox-${randomUUID()}`;
  const sql = readFileSync(new URL("../db/migrations/0073-drop-render-app-storage.sql", import.meta.url), "utf8");
  try {
    await pool.query(
      "INSERT INTO render_deploy_bodies(tenant_id, id, json) VALUES ($1, $2, $3::jsonb), ($1, $4, $5::jsonb)",
      [
        tenantId,
        legacyId,
        JSON.stringify({
          deploymentId: legacyId,
          appRegion: "oregon",
          serviceId: "srv-legacy",
          environmentId: "evm-legacy",
          host: "qm-app-legacy.onrender.com",
          token: "tok",
          liveVersion: 2,
          suspended: false,
          pending: { readinessNonce: "n" },
        }),
        sandboxId,
        JSON.stringify({
          deploymentId: sandboxId,
          sandboxId: "sbx-1",
          host: "sbx-1--80.sandbox.onrender.com",
          token: "tok",
          liveVersion: 1,
          suspended: false,
        }),
      ],
    );
    await assert.rejects(pool.query(sql), new RegExp(`render-migrate-apps.*${tenantId}/${legacyId}`));
    await pool.query(
      "UPDATE render_deploy_bodies SET json = json - ARRAY['serviceId', 'environmentId'] WHERE tenant_id = $1 AND id = $2",
      [tenantId, legacyId],
    );
    await pool.query(sql);
    const rows = await pool.query<{ id: string; json: Record<string, unknown> }>(
      "SELECT id, json FROM render_deploy_bodies WHERE tenant_id = $1 AND id IN ($2, $3)",
      [tenantId, legacyId, sandboxId],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r.json]));
    assert.deepEqual(byId.get(legacyId), {
      deploymentId: legacyId,
      token: "tok",
      suspended: false,
    });
    assert.equal(byId.get(sandboxId)?.sandboxId, "sbx-1");
    assert.equal((await pool.query("SELECT to_regclass('public.render_app_storage') AS tbl")).rows[0]!.tbl, null);
  } finally {
    await pool.query("DELETE FROM render_deploy_bodies WHERE tenant_id = $1 AND id IN ($2, $3)", [
      tenantId,
      legacyId,
      sandboxId,
    ]);
    await pool.end();
  }
});

test("migration 0081 clears the sizes saved on AWS computers alone", async () => {
  const pool = createPgPool(databaseUrl);
  const old = { memoryGb: 8, spec: { cpus: 4, memoryMb: 8192, diskGb: 8 } };
  const add = "INSERT INTO sandbox_resources(tenant_id, id, json) SELECT id, $1, $2 FROM tenants LIMIT 1";
  for (const backend of ["aws", "modal"]) await pool.q(add, [backend, { backend, ...old }]);
  await pool.q(readFileSync("db/migrations/0082-clear-aws-computer-sizes.sql", "utf8"));
  const rows = await pool.q("SELECT json - 'backend' AS json FROM sandbox_resources ORDER BY id");
  await pool.close();
  assert.deepEqual(rows, [{ json: { spec: {} } }, { json: old }]);
});
