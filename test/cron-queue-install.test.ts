import { test } from "node:test";
import assert from "node:assert/strict";
import { createPgBossCronQueue, installCronQueue } from "../src/cron/job-queue.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { installTestCronQueue } from "./support/cron-scheduler.ts";
import { appUrl, TEST_TENANT } from "./support/test-tenant.ts";

const skip = process.env.DATABASE_URL ? false : "set DATABASE_URL (a Postgres) to run the cron queue install tests";

test("the owner installs the cron queue at migrate time and the app login only uses it", { skip }, async () => {
  const databaseUrl = testDatabaseUrl();
  const fired: string[] = [];
  const handlers = { onFire: async (job: { cronId: string }) => void fired.push(job.cronId) };
  const queue = createPgBossCronQueue(appUrl(databaseUrl));
  await assert.rejects(queue.start(handlers), /cron queue schema pgboss is at version none/);
  await installTestCronQueue(databaseUrl);
  await installCronQueue(appUrl(databaseUrl));
  try {
    await queue.start(handlers);
    await queue.enqueueFire({ tenantId: TEST_TENANT, cronId: "c1", scheduledAt: Date.now() });
    const deadline = Date.now() + 10_000;
    while (!fired.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(fired, ["c1"]);
  } finally {
    await queue.stop();
  }
});
