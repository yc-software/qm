import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { withTenant } from "../src/tenants/context.ts";
import { twoTenants } from "./support/two-tenants.ts";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";

test("Render sandboxes can start without S3 storage configuration", async () => {
  const built = buildApp(
    testConfig({
      sandboxBackend: "render",
      databaseUrl: "postgres://unused/unused",
      snapshotStore: "local",
      s3Bucket: undefined,
      renderSandbox: {
        apiKey: "render-test-key",
        workspaceId: "tea-test",
        image: `ghcr.io/yc-software/qm/sandbox-base:${"c".repeat(40)}@sha256:${"d".repeat(64)}`,
      },
    }),
  );
  await built.runtime.stop();
});

test("Render sandbox namespaces persist separately for each tenant", { skip: !process.env.DATABASE_URL }, async (t) => {
  const db = await twoTenants();
  t.after(() => db.close());
  const [first, second] = db.tenants;
  const map = createPostgresMap<{ id: string }>(db.app, "render_sandbox_namespace");
  await withTenant(first, () => map.putIfAbsent("singleton", { id: "first" }));
  assert.equal(await withTenant(second, () => map.get("singleton")), null);
  await withTenant(second, () => map.putIfAbsent("singleton", { id: "second" }));
  assert.deepEqual(await withTenant(first, () => map.get("singleton")), { id: "first" });
});
