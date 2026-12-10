import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cron } from "../src/triggers/types.ts";
import type { CronRuntime } from "../src/cron/runtime.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { CODEX_SUBSCRIPTION_PROVIDER } from "../src/model/pi-models.ts";
import { personalScope, scopeActor, scopeId } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { runNowSettled } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";
import type { AddressInfo } from "node:net";

const personal = { modelId: "codex/gpt-6.1-sol", effortLevel: "medium", fastMode: false };
const pin = { ...personal, effortLevel: "high" };
const company = { modelId: "claude-haiku-4-5", fastMode: false };
const schedule = { cron: "0 9 * * *", timezone: "UTC" };
const owner = "U1";
const scope = personalScope(owner);
const input = { owner, createdBy: owner, ownerScopeId: scope, schedule, action: "Reply with OK." };

test("cron API and scheduler inherit the same owner default, with the owner subscription only", async (t) => {
  const agent = createMockAgent();
  const calls: Pick<AgentTurnInput, "runtime" | "providerKeys">[] = [];
  const built = buildApp(testConfig({ securityScreen: "off" }), {
    agent: {
      ...agent,
      runTurn: (turn) => {
        calls.push(turn);
        return agent.runTurn(turn);
      },
    },
  });
  await built.config.setRuntimeSelection("org:default-org", company);
  await built.config.setPurposeRuntime("cron", { ...company, effortLevel: "low" });
  await built.config.setRuntimeSelection(scope, personal);
  await built.config.setPersonalModelAuth(owner, true, "openai");
  await built.userModelCredentials.setOAuth(owner, "openai", {
    accessToken: "test-owner-codex-token",
    refreshToken: "test-owner-refresh",
    expiresAt: Date.now() + 3_600_000,
  });
  const server = createInsecureTestServer(built.app, testCore(built));
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/crons";
  const req = (path: string, method = "GET", body?: object) =>
    fetch(url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const created = await req("", "POST", { ...input, runtime: pin });
  assert.equal(created.status, 200, await created.clone().text());
  const { cron } = (await created.json()) as { cron: Cron };
  const detail = "/" + cron.id + "?principalId=" + owner;
  const read = async () => (await (await req(detail)).json()) as { cron: Cron; resolvedRuntime: CronRuntime };
  assert.deepEqual((await read()).resolvedRuntime.runtime, pin);
  const cleared = await req(detail, "PATCH", { runtime: null });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  assert.equal((await read()).cron.runtime, null);
  assert.deepEqual((await read()).resolvedRuntime.runtime, personal);

  await built.config.setRuntimeSelection(scope, { ...personal, effortLevel: "low" });
  const selected = (await read()).resolvedRuntime;
  assert.deepEqual(selected.runtime, { ...personal, effortLevel: "low" });
  assert.equal(selected.modelAccount, "openai");

  await built.scheduler.tick(cron.nextFireAt!);
  assert.deepEqual(calls.at(-1)?.runtime, selected.runtime);
  assert.equal(calls.at(-1)?.providerKeys?.[CODEX_SUBSCRIPTION_PROVIDER], "test-owner-codex-token");
  const otherOwner = "U2";
  await built.config.setPersonalModelAuth(otherOwner, true, "openai");
  await assert.rejects(
    built.app.createCron({
      ...input,
      owner: otherOwner,
      createdBy: otherOwner,
      ownerScopeId: personalScope(otherOwner),
      runtime: pin,
    }),
    /personal AI account/,
  );
  assert.equal((await req("/" + cron.id + "?principalId=" + otherOwner)).status, 404);
  const callCount = calls.length;
  await built.userModelCredentials.delete(owner, "openai");
  await runNowSettled(built.scheduler, cron.id);
  assert.equal(calls.length, callCount);
  assert.match(
    (await built.crons.listFires(cron.id)).runs.find((r) => r.status === "failed")?.note ?? "",
    /personal AI account/,
  );

  await built.app.setCronDestination(
    cron.id,
    {
      type: "principal",
      target: otherOwner,
      audienceScopeId: personalScope(otherOwner),
    },
    { actorId: owner },
  );
  const recipientRead = await req("/" + cron.id + "?principalId=" + otherOwner);
  assert.equal(recipientRead.status, 200);
  assert.equal(Object.hasOwn((await recipientRead.json()) as object, "resolvedRuntime"), false);

  const room = scopeId("channel", "C1");
  const maintenance = await built.app.cronRuntime({ ...input, ownerScopeId: room, owner: scopeActor(room) });
  assert.deepEqual(maintenance, { runtime: company, modelAccount: "company", pin: false });
  await built.config.setWebuiModels("org:default-org", [company.modelId]);
  const companyCron = { modelId: "claude-sonnet-5", effortLevel: "low" };
  await built.config.setPurposeRuntime("cron", companyCron);
  const systemPin = await built.app.cronRuntime({
    ...input,
    ownerScopeId: room,
    owner: scopeActor(room),
    runtime: companyCron,
  });
  assert.deepEqual(systemPin, { runtime: companyCron, modelAccount: "company", pin: true });
  await built.config.setWebuiModels("org:default-org", [company.modelId, companyCron.modelId]);
  await built.config.setPurposeRuntime("cron", { modelId: "retired-cron-model" });
  const afterRetirement = await built.app.cronRuntime({
    ...input,
    ownerScopeId: room,
    owner: scopeActor(room),
    runtime: companyCron,
  });
  assert.deepEqual(afterRetirement, systemPin);
});
