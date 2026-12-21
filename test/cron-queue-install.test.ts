import { test } from "node:test";
import assert from "node:assert/strict";
import { createPgBossCronQueue, cronQueueMisconfigured, installCronQueue } from "../src/cron/job-queue.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { grantAppRole } from "../src/persistence/app-role-grants.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { settle } from "./support/settle.ts";
import { APP_ROLE, appUrl, ownerUrl, TEST_TENANT } from "./support/test-tenant.ts";

test("the owner installs the cron queue at migrate time and the app login only uses it", async () => {
  const databaseUrl = testDatabaseUrl();
  const fired: string[] = [];
  const handlers = { onFire: async (job: { cronId: string }) => void fired.push(job.cronId) };
  const early = createPgBossCronQueue(appUrl(databaseUrl));
  const refused = await early.start(handlers).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(cronQueueMisconfigured(refused), String(refused));
  await installCronQueue(ownerUrl(databaseUrl).toString());
  const owner = createPgPool(ownerUrl(databaseUrl).toString());
  await grantAppRole((text, params) => owner.q(text, params), APP_ROLE, "pgboss").finally(() => owner.close());
  await installCronQueue(appUrl(databaseUrl));
  const schedule = { name: "reconcile", cron: "*/10 * * * *" };
  const queue = createPgBossCronQueue(appUrl(databaseUrl), undefined, 1, { ...schedule, run: async () => {} });
  try {
    await queue.start(handlers);
    await queue.enqueueFire({ tenantId: TEST_TENANT, cronId: "c1", scheduledAt: Date.now() });
    await settle(async () => fired.length > 0);
    assert.deepEqual(fired, ["c1"]);
  } finally {
    await queue.stop();
  }
  const db = createPgPool(appUrl(databaseUrl));
  const disabled = createPgBossCronQueue(appUrl(databaseUrl), undefined, 1, schedule);
  const schedules = () => db.q("SELECT cron FROM pgboss.schedule WHERE name=$1", [schedule.name]);
  try {
    assert.deepEqual(await schedules(), [{ cron: schedule.cron }]);
    await disabled.start(handlers);
    assert.deepEqual(await schedules(), []);
  } finally {
    await disabled.stop();
    await db.close();
  }
});
