import { schedulerConfig } from "./support/cron-scheduler.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startQm } from "../src/start.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";

test("a turn submitted to QM booted by startQm completes", async (t) => {
  const config = await schedulerConfig({ allowUnauthenticatedCore: true, runWaitMs: 10_000 });
  const qm = await startQm(config, { agent: createMockAgent() });
  t.after(() => qm.stop());
  const conversation = { kind: "dm" as const, threadRef: "start-qm" };
  const result = await qm.built.app.turn({ surface: "test", actor: { externalId: "U1" }, conversation, text: "hello" });
  assert.equal(result.status, "ok", result.reason);
});

test("a missing cron queue that the app cannot install prevents background startup", async () => {
  await assert.rejects(startQm(testConfig()), { code: "42501" });
});

test("a rollback cannot take over with a newer cron queue schema", async () => {
  const config = await schedulerConfig({ signingSecret: crypto.randomUUID() });
  const db = createPgPool(config.databaseUrl!);
  await db.q("UPDATE pgboss.version SET version = version + 1").finally(() => db.close());
  await assert.rejects(startQm(config), /cron queue schema pgboss is at version/);
});
