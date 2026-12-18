import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  setCustomProviders,
  resolveCustomModel,
  isCustomModelId,
  customModelCatalog,
  customModelsJson,
  validateCustomProviderSpec,
} from "../src/model/custom-providers.ts";
import { builtInModelCatalog } from "../src/model/model-catalog.ts";
import { createCustomProviderStore, type StoredCustomProvider } from "../src/model/model-credential-store.ts";
import {
  modelSupported,
  modelServiceable,
  modelSupportsForcedToolChoice,
  resolveModel,
} from "../src/model/pi-models.ts";
import { testMap } from "./support/test-database.ts";

afterEach(() => setCustomProviders([]));

const GATEWAY = {
  id: "acme-gateway",
  name: "Acme Gateway",
  protocol: "openai" as const,
  baseUrl: "https://llm.acme.internal/v1",
  models: [{ id: "acme-large", name: "Acme Large", contextWindow: 200_000, maxTokens: 16_000, input: 2, output: 8 }],
};

test("a registered custom model resolves with the provider's protocol and base URL", () => {
  setCustomProviders([GATEWAY]);
  const model = resolveCustomModel("custom/acme-gateway/acme-large");
  assert.ok(model);
  assert.equal(model.provider, "acme-gateway");
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, "https://llm.acme.internal/v1");
  assert.equal(model.contextWindow, 200_000);
  assert.equal(model.cost.input, 2);
});

test("anthropic-protocol providers produce anthropic-messages models with defaults", () => {
  setCustomProviders([
    {
      id: "eu-anthropic",
      name: "EU Anthropic-compatible",
      protocol: "anthropic",
      baseUrl: "https://eu.example.com",
      models: [{ id: "eu-claude" }],
    },
  ]);
  const model = resolveCustomModel("custom/eu-anthropic/eu-claude");
  assert.ok(model);
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.contextWindow, 128_000);
  assert.equal(model.cost.input, 0);
});

test("only Claude models that reject forced tool_choice stop forcing it, built in or behind a custom provider", () => {
  const rejecting = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"];
  const ids = [...rejecting, "claude-fable-5", "claude-opus-5", "claude-haiku-5-5"];
  setCustomProviders([
    {
      id: "eu",
      name: "EU",
      protocol: "anthropic",
      baseUrl: "https://eu.example.com",
      models: ids.map((id) => ({ id })),
    },
  ]);
  for (const id of ids)
    for (const model of [resolveModel(id), resolveModel(`custom/eu/${id}`)])
      assert.equal(model && modelSupportsForcedToolChoice(model), !rejecting.includes(id), model?.id);
});

test("openai-responses survives both custom model mappings", () => {
  setCustomProviders([
    {
      id: "responses-gateway",
      name: "Responses Gateway",
      protocol: "openai-responses",
      baseUrl: "https://responses.example.com/v1",
      models: [{ id: "responses-model" }],
    },
  ]);
  assert.equal(resolveCustomModel("custom/responses-gateway/responses-model")?.api, "openai-responses");
  const generated = customModelsJson() as { providers: Record<string, { api: string }> };
  assert.equal(generated.providers["responses-gateway"]?.api, "openai-responses");
});

test("custom models resolve in their own namespace, so they never shadow a built-in of the same name", () => {
  setCustomProviders([{ ...GATEWAY, models: [{ id: "acme-large" }, { id: "claude-opus-5", name: "impostor" }] }]);
  assert.equal(resolveModel("custom/acme-gateway/acme-large")?.provider, "acme-gateway");
  assert.equal(resolveModel("custom/acme-gateway/claude-opus-5")?.name, "impostor");
  assert.equal(String(resolveModel("claude-opus-5")?.provider), "anthropic");
});

test("custom models are gated to the agent", () => {
  setCustomProviders([GATEWAY]);
  assert.equal(modelSupported("custom/acme-gateway/acme-large"), true);
});

test("a registered custom model is serviceable regardless of built-in key availability", () => {
  setCustomProviders([GATEWAY]);
  assert.equal(
    modelServiceable("custom/acme-gateway/acme-large", { anthropic: false, openai: false, openrouter: false }),
    true,
  );
});

test("catalog lists custom models; clearing the registry removes them", () => {
  setCustomProviders([GATEWAY]);
  assert.deepEqual(customModelCatalog(), [
    { id: "custom/acme-gateway/acme-large", name: "Acme Large", provider: "acme-gateway" },
  ]);
  setCustomProviders([]);
  assert.equal(isCustomModelId("custom/acme-gateway/acme-large"), false);
  assert.equal(resolveModel("custom/acme-gateway/acme-large"), undefined);
});

test("spec validation rejects reserved ids, bad slugs, bad URLs, and empty model lists", () => {
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, id: "openai" }), /reserved/);
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, id: "Not A Slug" }), /slug/);
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, baseUrl: "ftp://x" }), /http/);
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, baseUrl: "https://x?y=1" }), /query/);
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, models: [] }), /at least one model/);
  assert.throws(() => validateCustomProviderSpec({ ...GATEWAY, models: [{ id: "a" }, { id: "a" }] }), /duplicate/);
});

test("spec validation accepts large catalogs and long names", () => {
  const models = Array.from({ length: 201 }, (_, i) => ({
    id: `model-${i}-${"x".repeat(250)}`,
    name: "n".repeat(300),
  }));
  validateCustomProviderSpec({ ...GATEWAY, id: `acme-${"g".repeat(40)}`, name: "A".repeat(150), models });
});

test("store round-trip: upsert encrypts the key, statuses never leak it, delete disables", async () => {
  const backing = testMap<StoredCustomProvider>();
  const store = createCustomProviderStore({ backing, keyMaterial: "test-key-material" });

  await store.upsert(GATEWAY, "sk-secret-123", "admin@example.com");
  const statuses = await store.statuses();
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0]!.hasKey, true);
  assert.equal(JSON.stringify(statuses).includes("sk-secret-123"), false);

  const raw = await backing.get("acme-gateway");
  assert.ok(raw?.apiKeyEnc);
  assert.equal(raw!.apiKeyEnc!.includes("sk-secret-123"), false);

  assert.equal(await store.resolveKey("acme-gateway"), "sk-secret-123");
  assert.deepEqual(await store.enabled(), [GATEWAY]);

  await store.upsert({ ...GATEWAY, name: "Renamed" }, undefined, "admin@example.com");
  assert.equal(await store.resolveKey("acme-gateway"), "sk-secret-123");
  for (const moved of [{ baseUrl: "https://attacker.example/v1" }, { protocol: "anthropic" as const }])
    await assert.rejects(store.upsert({ ...GATEWAY, ...moved }, undefined, "a@b.c"), /re-enter the API key/);
  assert.deepEqual(await store.enabled(), [{ ...GATEWAY, name: "Renamed" }]);

  assert.equal(await store.delete("acme-gateway", "admin@example.com"), true);
  assert.equal(await store.resolveKey("acme-gateway"), null);
  assert.deepEqual(await store.enabled(), []);
  assert.equal((await store.statuses())[0]!.disabled, true);
  assert.equal((await store.statuses())[0]!.hasKey, false);
  await store.upsert(GATEWAY, undefined, "admin@example.com");
  assert.equal(await store.resolveKey("acme-gateway"), null);
  assert.equal(await store.delete("never-existed", "admin@example.com"), false);
});

test("store validates specs on upsert", async () => {
  const store = createCustomProviderStore({
    backing: testMap<StoredCustomProvider>(),
    keyMaterial: "k",
  });
  await assert.rejects(store.upsert({ ...GATEWAY, id: "anthropic" }, "k", "a@b.c"), /reserved/);
});

test("registered models surface in the catalog and vanish on unregister", () => {
  setCustomProviders([
    {
      id: "deepseek",
      name: "DeepSeek",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
    },
  ]);
  const catalog = builtInModelCatalog();
  const entry = catalog.find((m) => m.id === "custom/deepseek/deepseek-chat");
  assert.ok(entry, "custom model appears in the catalog");
  assert.equal(entry!.provider, "deepseek");
  setCustomProviders([]);
  assert.ok(!builtInModelCatalog().some((m) => m.id === "custom/deepseek/deepseek-chat"));
});

test("catalog cache invalidates immediately when the custom registry changes", async () => {
  const { selectableModelCatalog } = await import("../src/model/model-catalog.ts");
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({ data: [] }), { status: 200 });
  setCustomProviders([]);
  const before = await selectableModelCatalog(fetcher);
  assert.ok(!before.some((m) => m.id === "custom/freshco/fresh-model"));
  setCustomProviders([
    {
      id: "freshco",
      name: "FreshCo",
      protocol: "openai",
      baseUrl: "https://fresh.example.com/v1",
      models: [{ id: "fresh-model" }],
    },
  ]);
  try {
    const after = await selectableModelCatalog(fetcher);
    assert.ok(
      after.some((m) => m.id === "custom/freshco/fresh-model"),
      "new registration visible without waiting out the TTL",
    );
  } finally {
    setCustomProviders([]);
  }
  const cleared = await selectableModelCatalog(fetcher);
  assert.ok(!cleared.some((m) => m.id === "custom/freshco/fresh-model"), "removal visible immediately too");
});

for (const field of ["contextWindow", "maxTokens"] as const) {
  test(`custom provider ${field} must be a positive safe integer`, () => {
    for (const value of [0, -1, 2048.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      assert.throws(
        () => validateCustomProviderSpec({ ...GATEWAY, models: [{ id: "acme-large", [field]: value }] }),
        /positive safe integer/,
        `${field}=${value}`,
      );
    }
    assert.doesNotThrow(() =>
      validateCustomProviderSpec({ ...GATEWAY, models: [{ id: "acme-large", [field]: 8192 }] }),
    );
    assert.doesNotThrow(() =>
      validateCustomProviderSpec({ ...GATEWAY, models: [{ id: "acme-large", input: 0.25, output: 0 }] }),
    );
  });
}

for (const protocol of ["openai", "openai-responses", "anthropic"] as const) {
  for (const reasoning of [undefined, false, true]) {
    test(`custom ${protocol} reasoning=${reasoning} survives persistence and runtime mappings`, async () => {
      const spec = { ...GATEWAY, protocol, models: [{ ...GATEWAY.models[0]!, reasoning }] };
      const backing = testMap<StoredCustomProvider>();
      const store = createCustomProviderStore({ backing, keyMaterial: "reasoning-test" });
      await store.upsert(spec, "local", "admin@example.com");
      const reloaded = createCustomProviderStore({ backing, keyMaterial: "reasoning-test" });
      setCustomProviders(await reloaded.enabled());
      const model = resolveCustomModel("custom/acme-gateway/acme-large")!;
      assert.equal(model.reasoning, reasoning ?? false);
      const json = customModelsJson() as {
        providers: Record<string, { models: Array<{ reasoning: boolean; cost: typeof model.cost }> }>;
      };
      assert.equal(json.providers[spec.id]!.models[0]!.reasoning, reasoning ?? false);
      assert.deepEqual(json.providers[spec.id]!.models[0]!.cost, model.cost);
      assert.deepEqual((await reloaded.statuses())[0]!.models, JSON.parse(JSON.stringify(spec.models)));
    });
  }
}

test("custom provider reasoning rejects non-boolean capabilities", () => {
  for (const reasoning of ["true", "false", 0, 1, null, {}]) {
    assert.throws(
      () => validateCustomProviderSpec({ ...GATEWAY, models: [{ id: "acme-large", reasoning } as never] }),
      /reasoning must be a boolean/,
    );
  }
});
