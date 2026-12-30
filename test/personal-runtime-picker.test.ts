import { groupPair, storeGroups } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp as buildProductionApp } from "../src/wiring.ts";
import { stopAtEnd, testCore } from "./support/build-app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { testConfig } from "./support/test-config.ts";
import type { pickerRuntimeConfigBody, userRuntimeConfigBody } from "../src/api/runtime-config.ts";
import { resolveModel } from "../src/model/pi-models.ts";
import { replayableRequest } from "../src/core/orchestrator/turn-helpers.ts";
import { personalScope } from "../src/types.ts";

const buildApp = (...args: Parameters<typeof buildProductionApp>) => stopAtEnd(buildProductionApp(...args));

type Snapshot = Awaited<ReturnType<typeof userRuntimeConfigBody>>;

async function setup() {
  const built = buildApp(testConfig());
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    providerKeys: { anthropic: false, openai: false, openrouter: false },
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const get = async (user = "U1", scope = personalScope(user)) => {
    const response = await fetch(`${base}/v1/runtime-config?principalId=${user}&scopeId=${encodeURIComponent(scope)}`);
    assert.equal(response.status, 200);
    return response.json() as Promise<Snapshot>;
  };
  const put = (choice: object) =>
    fetch(`${base}/v1/runtime-config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: "U1", scopeId: personalScope("U1"), ...choice }),
    });
  return { built, get, put, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("personal API-key picker works without company keys, saves model and effort, and does not offer Fast on an own OpenAI key", async () => {
  const s = await setup();
  try {
    await s.built.userModelCredentials.setApiKey("U1", "openai", "synthetic-openai");
    await s.built.config.setPersonalModelAuth("U1", true, "openai");
    const before = await s.get();
    assert.ok(before.models.includes("gpt-5.6-terra"));
    assert.ok(before.models.every((id: string) => resolveModel(id)?.provider === "openai"));
    assert.ok(before.models.includes(before.effective.modelId));
    assert.equal(before.unavailableReason, undefined);
    assert.doesNotMatch(JSON.stringify(before), /synthetic-openai/);
    assert.ok(!before.fastModeModelIds.includes("gpt-5.6-terra"));
    const choice = { modelId: "gpt-5.6-terra", effortLevel: "high", fastMode: true };
    const saved = await s.put(choice);
    assert.equal(saved.status, 200);
    assert.deepEqual(((await saved.json()) as Snapshot).effective, { ...choice, fastMode: false });
    assert.deepEqual((await s.get()).effective, { ...choice, fastMode: false });
    assert.equal((await s.put({ ...choice, modelId: "claude-sonnet-5" })).status, 400);
    await s.built.userModelCredentials.delete("U1", "openai");
    assert.deepEqual((await s.get()).models, []);
    assert.equal((await s.put(choice)).status, 400);
  } finally {
    await s.close();
  }
});

for (const provider of ["anthropic", "openai"] as const) {
  test(`personal ${provider} OAuth picker advertises only compatible runtimes`, async () => {
    const s = await setup();
    try {
      await s.built.userModelCredentials.setOAuth("U1", provider, {
        accessToken: "synthetic-access",
        refreshToken: "synthetic-refresh",
        expiresAt: Date.now() + 3_600_000,
      });
      await s.built.config.setPersonalModelAuth("U1", true, provider);
      const config = await s.get();
      if (provider === "anthropic") {
        assert.ok(config.models.includes("claude-sonnet-5"));
        assert.ok(config.models.every((id: string) => resolveModel(id)?.provider === "anthropic"));
      } else {
        assert.ok(config.models.includes("codex/gpt-5.6-sol"));
        assert.ok(!config.models.includes("gpt-5.6-sol"));
      }
      assert.ok(config.models.includes(config.effective.modelId));
    } finally {
      await s.close();
    }
  });
}

test("personal picker keeps org restrictions and shared-scope caller isolation", async () => {
  const s = await setup();
  try {
    await s.built.userModelCredentials.setApiKey("U1", "openai", "synthetic-openai");
    await s.built.userModelCredentials.setApiKey("U2", "anthropic", "synthetic-anthropic");
    await s.built.config.setPersonalModelAuth("U1", true, "openai");
    await s.built.config.setPersonalModelAuth("U2", true, "anthropic");
    await storeGroups(s.built.directory, [groupPair("room", "U1"), groupPair("room", "U2")]);
    assert.ok((await s.get("U1", "group:room")).models.includes("gpt-5.6-terra"));
    assert.ok(!(await s.get("U2", "group:room")).models.includes("gpt-5.6-terra"));
    await s.built.config.setRuntimeSelection(personalScope("U1"), { modelId: "gpt-5.6-terra" });
    await s.built.config.setWebuiModels("org:default-org", ["gpt-5.6-sol"]);
    assert.ok(!(await s.get()).models.includes("gpt-5.6-terra"));
    assert.equal((await s.put({ modelId: "gpt-5.6-terra" })).status, 400);
    const refused = await s.built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: "web:U1:excluded-saved-model" },
      text: "hello",
      origin: { kind: "human" },
      async: true,
      model: "gpt-5.6-terra",
    });
    assert.equal(refused.status, "refused");
    await s.built.config.setWebuiModels("org:default-org", []);
    assert.ok((await s.get()).models.includes("gpt-5.6-terra"));
  } finally {
    await s.close();
  }
});

test("the picker offers company and connected accounts together, and a message runs on the one it picked", async () => {
  const s = await setup();
  try {
    await s.built.userModelCredentials.setApiKey("U1", "anthropic", "synthetic-anthropic");
    await s.built.userModelCredentials.setApiKey("U1", "openai", "synthetic-openai");
    await s.built.config.setPersonalModelAuth("U1", true, "anthropic");
    const offered = (await s.get()) as Snapshot & Awaited<ReturnType<typeof pickerRuntimeConfigBody>>;
    assert.equal(offered.account, "anthropic");
    assert.deepEqual(
      offered.otherAccounts.map(({ account }) => account),
      ["company", "openai"],
    );
    const send = (modelAccount: "company" | "openai", model: string) =>
      s.built.app.turn({
        surface: "web",
        actor: { externalId: "U1" },
        conversation: { kind: "dm", threadRef: `web:U1:pick-${modelAccount}` },
        text: "hello",
        origin: { kind: "human" },
        async: true,
        model,
        modelAccount,
      });
    const picked = await send("openai", "gpt-5.6-terra");
    const { request } = (await s.built.runs.get(picked.runId!))!;
    assert.deepEqual([request.modelAccount, request.model], ["openai", "gpt-5.6-terra"]);
    assert.equal(replayableRequest(request).modelAccount, "openai");
    assert.equal((await send("openai", "claude-sonnet-5")).status, "refused");
    await s.built.config.setIndividualModelAuth(true);
    const company = await send("company", "claude-sonnet-5");
    assert.equal((await s.built.runs.get(company.runId!))!.request.modelAccount, "anthropic");
    const required = (await s.get()) as typeof offered;
    assert.deepEqual(
      required.otherAccounts.map(({ account }) => account),
      ["openai"],
    );
  } finally {
    await s.close();
  }
});
