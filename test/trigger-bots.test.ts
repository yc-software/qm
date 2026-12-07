import { test } from "node:test";
import assert from "node:assert/strict";
import { createPgPool, migrateDatabase } from "../src/persistence/pg-pool.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import {
  createPostgresChannelPolicyStore,
  isTriggerBot,
  otherBots,
  parseTriggerBots,
} from "../src/surface-cache/channel-policy-store.ts";
import { createSurfaceToolDeps, type SurfaceToolsContext } from "../src/surfaces/surface-tools.ts";
import { turnPostKeys } from "../src/core/orchestrator/turn-helpers.ts";
import type { SandboxHandle } from "../src/sandbox/sandbox.ts";
import { orgId } from "../src/config.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testSurfaces } from "./support/single-process.ts";

test("trigger bots are keyed by Slack bot ID and match a bot's post by its bot ID or bot user ID", () => {
  assert.deepEqual(parseTriggerBots({ B0123456789: { name: " Deploy Bot " }, U0123456789: {} }), {
    bots: { B0123456789: { name: "Deploy Bot" }, U0123456789: {} },
  });
  assert.match(String((parseTriggerBots({ "Deploy Bot": {} }) as { error: string }).error), /bot IDs .*not names/);
  assert.match(String((parseTriggerBots([]) as { error: string }).error), /keyed by bot ID/);
  const bots = { B0123456789: {} };
  assert.equal(isTriggerBot(bots, { bot: true, botId: "B0123456789", authorId: "U0123456789" }), true);
  assert.equal(isTriggerBot({ U0123456789: {} }, { bot: true, botId: "B0123456789", authorId: "U0123456789" }), true);
  assert.equal(isTriggerBot(bots, { bot: true, botId: "B0OTHER" }), false);
  assert.equal(isTriggerBot(bots, { botId: "B0123456789" }), false, "only a bot's post can be a bot trigger");
  assert.equal(isTriggerBot({ constructor: {} }, { bot: true, botId: "constructor" }), true);
  assert.equal(isTriggerBot({}, { bot: true, botId: "toString" }), false);
});

function surfaceTools(channelPolicy: ReturnType<typeof createPostgresChannelPolicyStore>, cache: unknown) {
  return createSurfaceToolDeps({
    deps: { surfaces: testSurfaces(), deliveries: {}, channelPolicy, surfaceCache: cache, auditLog: { record() {} } },
    input: { surfaceTools: true },
    actor: { id: "U1" },
    conversation: { kind: "channel", channelRef: "C-trig" },
    session: { id: "S1" },
    scopeId: "channel:C-trig",
    defaultDestination: { type: "slack", target: "C-trig", audienceScopeId: "channel:C-trig" },
    internalAudience: true,
    strictReadOnly: false,
    blobTransfer: {},
    fileRegistration: {},
    provision: async () => ({ rootDir: "/root/workspace" }) as SandboxHandle,
    postProvenance() {
      return {};
    },
    postKeys: turnPostKeys("run-test"),
    spine: { surfaceOutboundCount: 0, crossConversationPosts: 0 },
  } as unknown as SurfaceToolsContext)!;
}

test("guidance turns trigger bots on and off by ID, names them from recent posts, and lists the bots seen here", async () => {
  const channelPolicy = createPostgresChannelPolicyStore(testDatabaseUrl());
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  await cache.ingest([
    {
      container: "C-trig",
      ts: "1.0",
      bot: true,
      botId: "B01GA",
      authorId: "U01GA",
      authorName: "Deploy Bot",
      text: "a",
    },
    { container: "C-trig", ts: "2.0", bot: true, botId: "B02YC", authorName: "News Bot", text: "b" },
    { container: "C-trig", ts: "3.0", authorId: "U1", authorName: "alice", text: "c" },
    { container: "C-trig", ts: "4.0", bot: true, botId: "B01GA", authorName: "Deploy Bot v2", text: "d" },
    { container: "C-trig", ts: "5.0", bot: true, self: true, botId: "BSELF", text: "e" },
  ]);
  const tools = surfaceTools(channelPolicy, cache);
  const before = await tools.getStandingOrder();
  assert.ok(before.ok);
  assert.deepEqual(before.otherBots, [
    { id: "B01GA", name: "Deploy Bot v2" },
    { id: "B02YC", name: "News Bot" },
  ]);
  assert.equal(before.bots, undefined);
  assert.equal((await tools.setStandingOrder(undefined, { B02YC: true, B09UNSEEN: true })).ok, true);
  assert.deepEqual((await channelPolicy.get("C-trig"))?.bots, { B02YC: { name: "News Bot" }, B09UNSEEN: {} });
  assert.equal((await tools.setStandingOrder(undefined, { B01GA: true, B09UNSEEN: false })).ok, true);
  assert.deepEqual((await channelPolicy.get("C-trig"))?.bots, {
    B02YC: { name: "News Bot" },
    B01GA: { name: "Deploy Bot v2" },
  });
  const after = await tools.getStandingOrder();
  assert.equal(after.ok && after.otherBots, undefined);
  assert.deepEqual(otherBots([{ id: "B01GA" }, { id: "B03X" }], { B01GA: {} }), [{ id: "B03X" }]);
  const named = await tools.setStandingOrder(undefined, { "News Bot": true });
  assert.equal(named.ok, false);
  assert.match(String(!named.ok && named.message), /bot IDs .*not names/);
  await Promise.all([channelPolicy.close(), cache.close()]);
});

test("0009-trigger-bots-by-id keys legacy ledgers by Slack bot ID and keeps bots whose own posts woke an acting run", async () => {
  const url = testDatabaseUrl();
  await migrateDatabase(url);
  const cache = createPostgresSurfaceCache(url);
  const policies = createPostgresChannelPolicyStore(url);
  const bot = (container: string, ts: string, botId: string, authorName: string) => ({
    container,
    ts,
    bot: true,
    botId,
    authorName,
    text: "x",
  });
  await cache.ingest([
    { ...bot("C-legacy", "1.0", "B01GA", "Deploy Bot"), authorId: "U01GA" },
    bot("C-other", "1.0", "B03DEPLOY", "DeployBot"),
    bot("C-legacy", "2.0", "B04NEWS", "NewsBot"),
    bot("C-alerts", "1.0", "B05SENTRY", "Sentry"),
    bot("C-alerts", "2.0", "B06CHATTY", "Chatty"),
    { container: "C-alerts", ts: "2.1", authorId: "U1", text: "look at this" },
    bot("C-alerts", "3.0", "B07QUIET", "Quiet"),
  ]);
  await policies.set("C-legacy", "watch", { bots: {} });
  await policies.set("C-alerts", "flag new errors");
  await policies.set("C-new", "watch", { bots: { B05NEW: { name: "New" } } });
  const pg = createPgPool(url);
  const legacy = {
    "deploy bot": { mode: "action" },
    deploybot: { mode: "user" },
    NewsBot: { mode: "rollup", rollupHours: 6 },
    Gone: { mode: "action" },
  };
  await pg.q("UPDATE channel_policy SET bots = $3::jsonb WHERE org_id = $1 AND container = $2", [
    orgId(),
    "C-legacy",
    JSON.stringify(legacy),
  ]);
  for (const [from, to, decision] of [
    ["1.0", "1.0", "act"],
    ["2.0", "2.1", "act"],
    ["3.0", "3.0", "ignore"],
  ])
    await pg.q(
      "INSERT INTO ambient_judgments(org_id, surface, container, decision, ts_from, ts_to, created_at) VALUES ($1, 'slack', 'C-alerts', $2, $3, $4, 1)",
      [orgId(), decision, from, to],
    );
  await pg.q("DELETE FROM qm_schema_migrations WHERE id = 'migrations/0009-trigger-bots-by-id'");
  await migrateDatabase(url);
  assert.deepEqual((await policies.get("C-legacy"))?.bots, {
    B01GA: { name: "deploy bot" },
    B03DEPLOY: { name: "deploybot" },
  });
  assert.deepEqual((await policies.get("C-alerts"))?.bots, { B05SENTRY: { name: "Sentry" } });
  assert.deepEqual((await policies.get("C-new"))?.bots, { B05NEW: { name: "New" } });
  assert.equal((await policies.history("C-alerts"))[0]?.setBy, "system:migration");
  assert.equal((await policies.history("C-new"))[0]?.setBy, undefined);
  assert.equal((await pg.q("SELECT to_regclass('ambient_cursors') AS t"))[0]!.t, null);
  await Promise.all([pg.close(), cache.close(), policies.close()]);
});
