import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { CODEX_SUBSCRIPTION_PROVIDER } from "../src/model/pi-models.ts";
import { personalScope } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { runNowSettled } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";

test("a personal-account owner's cron runs on the owner's account and runtime", async () => {
  const agent = createMockAgent();
  const calls: Pick<AgentTurnInput, "runtime" | "providerKeys">[] = [];
  const built = buildApp(testConfig({ securityScreen: "off" }), {
    agent: { ...agent, runTurn: (turn) => (calls.push(turn), agent.runTurn(turn)) },
  });
  const owner = "U1";
  const scope = personalScope(owner);
  const chosen = { modelId: "codex/gpt-6.1-sol", effortLevel: "low" };
  await built.config.setRuntimeSelection("org:default-org", { modelId: "claude-haiku-4-5" });
  await built.config.setPurposeRuntime("cron", { modelId: "claude-haiku-4-5" });
  await built.config.setRuntimeSelection(scope, chosen);
  await built.config.setPersonalModelAuth(owner, true, "openai");
  await built.userModelCredentials.setOAuth(owner, "openai", {
    accessToken: "owner-codex-token",
    refreshToken: "owner-refresh",
    expiresAt: Date.now() + 3_600_000,
  });
  const pin = { modelId: "codex/gpt-6.1-sol", effortLevel: "high" };
  const cron = await built.app.createCron({
    owner,
    createdBy: owner,
    ownerScopeId: scope,
    schedule: { cron: "0 9 * * *", timezone: "UTC" },
    action: "Reply with OK.",
    runtime: pin,
  });

  await runNowSettled(built.scheduler, cron.id);
  assert.equal(calls.at(-1)?.runtime?.modelId, pin.modelId);
  assert.equal(calls.at(-1)?.runtime?.effortLevel, pin.effortLevel);
  assert.equal(calls.at(-1)?.providerKeys?.[CODEX_SUBSCRIPTION_PROVIDER], "owner-codex-token");

  await built.app.updateCron(cron.id, { runtime: null }, { actorId: owner });
  await runNowSettled(built.scheduler, cron.id);
  assert.equal(calls.at(-1)?.runtime?.modelId, chosen.modelId);
  assert.equal(calls.at(-1)?.runtime?.effortLevel, chosen.effortLevel);
  assert.equal(calls.at(-1)?.providerKeys?.[CODEX_SUBSCRIPTION_PROVIDER], "owner-codex-token");

  const count = calls.length;
  await built.userModelCredentials.delete(owner, "openai");
  await runNowSettled(built.scheduler, cron.id);
  assert.equal(calls.length, count, "no fallback to company access");
  assert.equal((await built.crons.listFires(cron.id)).runs.at(-1)?.status, "refused");
});
