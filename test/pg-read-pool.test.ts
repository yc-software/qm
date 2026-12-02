import assert from "node:assert/strict";
import { test } from "node:test";
import { configurePgPooling, createPgPool, createPgReadPool } from "../src/persistence/pg-pool.ts";

const url = process.env.DATABASE_URL;

test("reads go to DATABASE_READ_URL when set and share the primary pool when not", { skip: !url }, async () => {
  const replicaUrl = new URL(url!);
  replicaUrl.searchParams.set("application_name", "qm_replica_test");
  configurePgPooling({ databaseUrl: url!, readUrl: replicaUrl.toString() });
  const [primary, replica] = [createPgPool(url!), createPgReadPool(url!)];
  configurePgPooling({ databaseUrl: url! });
  const fallback = createPgReadPool(url!);
  try {
    assert.equal((await replica.q("SHOW application_name"))[0]!.application_name, "qm_replica_test");
    assert.equal(await fallback.pool(), await primary.pool());
    assert.throws(() => configurePgPooling({ databaseUrl: url!, readUrl: "postgres://r/other" }), /same database/);
  } finally {
    await Promise.all([primary.close(), replica.close(), fallback.close()]);
    configurePgPooling({});
  }
});
