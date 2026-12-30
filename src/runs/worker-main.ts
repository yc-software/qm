import "./instrument.ts";
import { loadConfig } from "../config.ts";
import { buildApp, stopWithBackstop } from "../wiring.ts";
import { shutdownOnUncaught } from "../util/process-guard.ts";
import { migrateDatabase } from "../persistence/pg-pool.ts";
import { bindBootTenant, inBootTenant, readBootTenant } from "../tenants/boot.ts";
import { loadTenant } from "../tenants/cache.ts";
import { createServer } from "../api/server.ts";
import { apiServerDeps } from "../start.ts";

const config = loadConfig();
const built = buildApp(config, {
  slackEnv: () => ({ slackEnvTenant: tenant, slackEnvBotToken: config.slack?.botToken }),
});
if (config.databaseUrl) await migrateDatabase(config.databaseUrl);
const tenant = await bindBootTenant(() => readBootTenant(config.databaseUrl!));
if (tenant) await inBootTenant(tenant, loadTenant);
if (config.signingSecret && config.apiBaseUrl)
  createServer(built.app, apiServerDeps(config, process.env, built, tenant));
const { runtime } = built;
inBootTenant(tenant, () => runtime.start());
console.log(`[qm:worker] draining runs (org=${config.orgId}, workers=${config.workers})`);

let shuttingDown = false;
function shutdown(signal: string, fatal = false): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[qm:worker] ${signal} received, stopping`);
  stopWithBackstop(runtime, config.shutdownDrainMs, "qm:worker", fatal);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
shutdownOnUncaught("qm:worker", shutdown);
