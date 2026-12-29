import {
  groupPair,
  publicRoom,
  seedChannels,
  seedGroups,
  seedMembers,
  testMember,
} from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { createControlService } from "../src/api/control-service.ts";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";
import { runNowSettled } from "./support/settle.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { sharedChatScope } from "../src/sessions/shared-chat.ts";
import { personalScope } from "../src/types.ts";

const SECRET = "project-trigger-secret".repeat(3);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function signed(method: string, path: string, body = ""): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  return {
    "content-type": "application/json",
    "x-timestamp": String(ts),
    "x-signature": signRequest(SECRET, ts, `${method}\n${path}\n${body}`),
  };
}

function claims(actorId: string): CapabilityClaims {
  return {
    actorId,
    scopeId: personalScope(actorId),
    audienceScopeId: personalScope(actorId),
    internalAudience: true,
    exp: Date.now() + 60_000,
  };
}

async function token(actorId: string, scopeId: CapabilityClaims["scopeId"], scopeVersion?: string): Promise<string> {
  return await mintCapabilityToken(
    {
      actorId,
      scopeId,
      audienceScopeId: scopeId,
      internalAudience: true,
      ...(scopeVersion ? { scopeVersion } : {}),
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );
}

test("shared-chat trigger access follows current membership while Slack-group owner access is unchanged", async (t) => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "shared-chat-trigger-auth-")) }));
  await seedMembers(built.app, [
    testMember("owner", "Owner"),
    testMember("member", "Member"),
    testMember("teammate", "Teammate"),
  ]);
  await seedGroups(built.app, [groupPair("G-slack", "member")]);
  await seedChannels(built.app, [publicRoom("C-public", "public")], []);
  const chat = (await built.app.spawnSession("owner", { scopeId: personalScope("owner") }))!.session;
  assert.equal(
    (await built.app.addSessionParticipants(testTenant, chat.id, "owner", ["teammate"], ["teammate"])).status,
    "ok",
  );
  const chatScope = sharedChatScope(chat.threadRef);
  const initialVersion = await built.sharedChats.directory.version(chat.threadRef);
  assert.ok(initialVersion);
  const staleOwnerToken = await token("owner", chatScope, initialVersion);
  assert.equal(
    (await built.app.addSessionParticipants(testTenant, chat.id, "owner", ["member"], ["member"])).status,
    "ok",
  );

  const chatCron = await built.app.createCron({
    ownerScopeId: chatScope,
    owner: "member",
    createdBy: "member",
    action: "shared-chat secret",
    schedule: { everyMs: 60_000 },
  });
  const slackScope = "group:G-slack" as const;
  const slackCron = await built.app.createCron({
    ownerScopeId: slackScope,
    owner: "member",
    createdBy: "member",
    action: "slack task",
    schedule: { everyMs: 60_000 },
  });
  const publicCron = await built.app.createCron({
    ownerScopeId: "channel:C-public",
    owner: "owner",
    createdBy: "owner",
    action: "public task",
    schedule: { everyMs: 60_000 },
  });
  const chatWebhook = await built.app.createWebhook({
    ownerScopeId: chatScope,
    owner: "member",
    createdBy: "member",
    action: "shared-chat hook",
    verification: { scheme: "github", secret: "shared-chat-hook-secret" },
  });
  const slackWebhook = await built.app.createWebhook({
    ownerScopeId: slackScope,
    owner: "member",
    createdBy: "member",
    action: "slack hook",
    verification: { scheme: "github", secret: "slack-hook-secret" },
  });

  const control = createControlService(built.app, built.scheduler);
  assert.ok((await control.listCrons(claims("member"), testTenant)).crons.some((cron) => cron.id === chatCron.id));
  assert.ok((await control.listCrons(claims("owner"), testTenant)).visible.some((cron) => cron.id === chatCron.id));
  assert.ok((await control.listWebhooks(claims("owner"))).some((webhook) => webhook.id === chatWebhook.id));

  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
  });
  const base = await listen(server);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const currentVersion = await built.sharedChats.directory.version(chat.threadRef);
  assert.ok(currentVersion);
  const chatToken = await token("member", chatScope, currentVersion);
  const slackToken = await token("member", slackScope);
  assert.equal((await fetch(`${base}/v1/soul`, { headers: { "x-agent-capability": staleOwnerToken } })).status, 403);
  assert.equal((await fetch(`${base}/v1/soul`, { headers: { "x-agent-capability": chatToken } })).status, 200);
  assert.equal(
    (
      await fetch(`${base}/v1/crons`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-capability": chatToken },
        body: JSON.stringify({ schedule: { everyMs: 60_000 }, action: "shared-chat token task" }),
      })
    ).status,
    200,
  );

  assert.equal((await built.app.removeSessionParticipant(testTenant, chat.id, "owner", "member")).status, "ok");

  await runNowSettled(built.scheduler, chatCron.id);
  assert.equal(await built.crons.get(chatCron.id), null, "a shared-chat cron is deleted once its owner leaves");

  assert.equal((await fetch(`${base}/v1/soul`, { headers: { "x-agent-capability": chatToken } })).status, 403);
  assert.equal(
    (
      await fetch(`${base}/v1/crons`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-capability": chatToken },
        body: JSON.stringify({ schedule: { everyMs: 60_000 }, action: "revoked shared-chat token task" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/v1/soul`, { headers: { "x-agent-capability": await token("member", `personal:member`) } }))
      .status,
    200,
  );
  assert.equal((await fetch(`${base}/v1/soul`, { headers: { "x-agent-capability": slackToken } })).status, 200);

  const listedCrons = await built.app.listCronsForViewer("member");
  assert.ok(!listedCrons.owned.some((cron) => cron.id === chatCron.id));
  assert.ok(!listedCrons.visible.some((cron) => cron.id === chatCron.id));
  assert.ok(listedCrons.owned.some((cron) => cron.id === slackCron.id));

  const controlledCrons = await control.listCrons(claims("member"), testTenant);
  assert.ok(!controlledCrons.crons.some((cron) => cron.id === chatCron.id));
  assert.ok(!controlledCrons.visible.some((cron) => cron.id === chatCron.id));
  assert.ok(controlledCrons.crons.some((cron) => cron.id === slackCron.id));
  assert.equal((await control.getCron(chatCron.id, claims("member"))).ok, false);
  assert.equal((await control.patchCron(chatCron.id, { title: "hijack" }, claims("member"))).ok, false);
  assert.equal((await control.getCron(slackCron.id, claims("member"))).ok, true);

  const controlledWebhooks = await control.listWebhooks(claims("member"));
  assert.ok(!controlledWebhooks.some((webhook) => webhook.id === chatWebhook.id));
  assert.ok(controlledWebhooks.some((webhook) => webhook.id === slackWebhook.id));
  assert.equal((await control.setWebhookEnabled(chatWebhook.id, false, claims("member"), async () => true)).ok, false);

  const cronListPath = "/v1/crons?viewer=member";
  const cronList = await fetch(`${base}${cronListPath}`, { headers: signed("GET", cronListPath) });
  const cronBody = (await cronList.json()) as { crons: Array<{ id: string }>; visible: Array<{ id: string }> };
  assert.ok(![...cronBody.crons, ...cronBody.visible].some((cron) => cron.id === chatCron.id));
  assert.ok(cronBody.crons.some((cron) => cron.id === slackCron.id));

  for (const suffix of [
    `/v1/crons/${chatCron.id}?principalId=member`,
    `/v1/crons/${chatCron.id}/runs?principalId=member`,
  ]) {
    assert.equal((await fetch(`${base}${suffix}`, { headers: signed("GET", suffix) })).status, 404);
  }
  const chatPatchPath = `/v1/crons/${chatCron.id}?principalId=member`;
  const chatPatchBody = JSON.stringify({ title: "hijack" });
  assert.equal(
    (
      await fetch(`${base}${chatPatchPath}`, {
        method: "PATCH",
        headers: signed("PATCH", chatPatchPath, chatPatchBody),
        body: chatPatchBody,
      })
    ).status,
    404,
  );
  const slackGetPath = `/v1/crons/${slackCron.id}?principalId=member`;
  assert.equal((await fetch(`${base}${slackGetPath}`, { headers: signed("GET", slackGetPath) })).status, 200);
  const publicGetPath = `/v1/crons/${publicCron.id}?principalId=member`;
  assert.equal((await fetch(`${base}${publicGetPath}`, { headers: signed("GET", publicGetPath) })).status, 200);
  const publicRunsPath = `/v1/crons/${publicCron.id}/runs?principalId=member`;
  assert.equal((await fetch(`${base}${publicRunsPath}`, { headers: signed("GET", publicRunsPath) })).status, 404);

  const webhookListPath = "/v1/webhooks?viewer=member";
  const webhookList = await fetch(`${base}${webhookListPath}`, { headers: signed("GET", webhookListPath) });
  const webhookBody = (await webhookList.json()) as { webhooks: Array<{ id: string }> };
  assert.ok(!webhookBody.webhooks.some((webhook) => webhook.id === chatWebhook.id));
  assert.ok(webhookBody.webhooks.some((webhook) => webhook.id === slackWebhook.id));

  const chatDisablePath = `/v1/webhooks/${chatWebhook.id}/disable?principalId=member`;
  assert.equal(
    (
      await fetch(`${base}${chatDisablePath}`, {
        method: "POST",
        headers: signed("POST", chatDisablePath),
      })
    ).status,
    404,
  );
  const slackDisablePath = `/v1/webhooks/${slackWebhook.id}/disable?principalId=member`;
  assert.equal(
    (
      await fetch(`${base}${slackDisablePath}`, {
        method: "POST",
        headers: signed("POST", slackDisablePath),
      })
    ).status,
    200,
  );
});
