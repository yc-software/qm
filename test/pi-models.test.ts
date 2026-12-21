import { MODEL_PROVIDERS, setProviderBaseUrls } from "../src/model/provider-endpoints.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_REGISTRY } from "../src/model/model-registry.ts";
import { MODEL_CLASSES, modelClassMembers } from "../src/model/model-classes.ts";
import {
  auxiliaryModelFor,
  auxiliaryModelForProvider,
  defaultModel,
  defaultModelForProvider,
  modelServiceable,
  onlyProvider,
  resolveModel,
  getRequiredModel,
  SELECTABLE_BASE_MODELS,
  contextTokenBudgetForModel,
  codexProviderModelId,
  codexSubscriptionModelId,
  modelSupportsFastMode,
  fastModeModelIds,
  modelDisplayName,
} from "../src/model/pi-models.ts";

test("every selectable base model resolves against the pi-ai registry", () => {
  for (const m of SELECTABLE_BASE_MODELS) {
    const model = getRequiredModel(m.id);
    assert.equal(model.id, modelClassMembers(m.id)?.[0] ?? m.id);
    assert.ok(
      Object.values(model.cost).every((rate) => typeof rate !== "number" || rate >= 0),
      m.id,
    );
    assert.ok(
      ["anthropic", "openai", "openrouter"].includes(String(model.provider)),
      `${m.id} has unexpected provider ${model.provider}`,
    );
  }
});

test("selectable models span providers (multi-provider is wired)", () => {
  const providers = new Set(SELECTABLE_BASE_MODELS.map((m) => getRequiredModel(m.id).provider));
  assert.ok(providers.has("anthropic"), "expected at least one Anthropic model");
  assert.ok(providers.has("openai"), "expected at least one OpenAI model (gpt-5.6)");
  assert.ok(providers.has("openrouter"), "expected an OpenRouter-hosted open-model option");
});

test("codex subscription ids stay namespaced inside QM and bare toward the provider", () => {
  assert.equal(codexSubscriptionModelId("gpt-5.6-sol"), "codex/gpt-5.6-sol");
  assert.equal(codexSubscriptionModelId("codex/gpt-5.6-sol"), "codex/gpt-5.6-sol");
  assert.equal(codexProviderModelId("codex/gpt-5.6-sol"), "gpt-5.6-sol");
  assert.equal(codexProviderModelId("gpt-5.6-sol"), "gpt-5.6-sol");
  const subscription = getRequiredModel("codex/gpt-5.6-sol");
  assert.equal(subscription.id, "codex/gpt-5.6-sol");
  assert.equal(String(subscription.provider), "openai-codex");
  assert.equal(getRequiredModel(codexProviderModelId(subscription.id)).provider, "openai");
});

test("unknown models are not silently accepted", () => {
  assert.equal(resolveModel("claude-not-a-real-model"), undefined);
  assert.throws(() => getRequiredModel("claude-not-a-real-model"), /Unsupported model/);
});

test("the default base model follows the providers a deployment can actually bill", () => {
  for (const provider of MODEL_PROVIDERS) {
    const only = onlyProvider(provider);
    const chosen = defaultModel(undefined, only);
    assert.equal(
      modelServiceable(chosen, only),
      true,
      `a ${provider}-only deployment must default to a model ${provider} can serve, got ${chosen}`,
    );
  }
  assert.equal(defaultModel(undefined, onlyProvider("openrouter")), "openrouter/auto");
  assert.equal(defaultModel(undefined, onlyProvider("openai")), "gpt-sol-latest");
  assert.equal(
    defaultModel(undefined, { anthropic: false, openai: false, openrouter: false, codexOAuth: true }),
    "gpt-sol-latest",
  );
});

test("provider-blind callers and explicit pins keep the shipped default", () => {
  assert.equal(defaultModel(), "claude-opus-latest");
  assert.equal(defaultModel(undefined, onlyProvider("anthropic")), "claude-opus-latest");
  assert.equal(
    defaultModel("claude-sonnet-5", onlyProvider("openrouter")),
    "claude-sonnet-5",
    "an explicit pin is never silently swapped — the mismatch is rejected at config load instead",
  );
  assert.equal(
    defaultModel(undefined, { anthropic: false, openai: false, openrouter: false }),
    "claude-opus-latest",
    "with no provider at all the shipped default stands rather than an arbitrary pick",
  );
});

test("each provider has a default model", () => {
  assert.equal(defaultModelForProvider("openrouter"), "openrouter/auto");
  assert.equal(defaultModelForProvider("anthropic"), "claude-opus-latest");
});

test("the curated catalog contains only current model families", () => {
  assert.deepEqual(
    SELECTABLE_BASE_MODELS.map((model) => model.id),
    [
      "claude-opus-latest",
      "claude-fable-latest",
      "claude-sonnet-latest",
      "claude-haiku-latest",
      "gpt-sol-latest",
      "gpt-terra-latest",
      "gpt-luna-latest",
      "gpt-sol-ultrafast-latest",
      "gpt-astra-latest",
      "gpt-astra-ultrafast-latest",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-6.2-sol",
      "gpt-6.2-sol-ultrafast",
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-astra-ultrafast",
      "gpt-6-astra",
      "gpt-6-astra-ultrafast",
      "gpt-6.1-sol",
      "gpt-6.1-sol-ultrafast",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-luna",
      "openrouter/auto",
    ],
  );
  assert.equal(getRequiredModel("gpt-5.6-sol").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6.2-sol").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6.2-astra").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6-astra").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6-sol").contextWindow, 1_050_000);
  assert.equal(getRequiredModel("gpt-6-luna").contextWindow, 1_050_000);
  const sol61 = getRequiredModel("gpt-6.1-sol");
  assert.equal(sol61.contextWindow, 1_050_000);
  assert.equal(sol61.maxTokens, 128_000);
  assert.equal(String(sol61.provider), "openai");
  assert.equal(sol61.api, "openai-responses");
  assert.deepEqual(sol61.cost, {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  });
  assert.equal(sol61.thinkingLevelMap?.off, null);
  assert.equal(sol61.thinkingLevelMap?.minimal, null);
  assert.equal(sol61.thinkingLevelMap?.max, "max");
  assert.equal(modelSupportsFastMode("gpt-6.1-sol"), true);
  assert.equal(contextTokenBudgetForModel("gpt-6.1-sol"), 150_000);
  const sol62 = getRequiredModel("gpt-6.2-sol");
  assert.deepEqual(sol62.cost, sol61.cost);
  assert.equal(sol62.thinkingLevelMap?.off, null);
  assert.equal(sol62.thinkingLevelMap?.minimal, null);
  const astra62 = getRequiredModel("gpt-6.2-astra");
  assert.deepEqual(astra62.cost, {
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  });
  assert.equal(astra62.thinkingLevelMap?.off, null);
  const astra63 = getRequiredModel("gpt-6.3-astra");
  assert.deepEqual(astra63.cost, astra62.cost);
  assert.equal(astra63.contextWindow, 1_050_000);
  assert.equal(astra63.thinkingLevelMap?.minimal, null);
  assert.equal(modelSupportsFastMode("gpt-6.3-astra"), true);
  assert.deepEqual(getRequiredModel("gpt-6-sol").cost, {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }],
  });
  assert.deepEqual(getRequiredModel("gpt-6-luna").cost, {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  });
});

test("every versioned registry model belongs to exactly one class, newest first", () => {
  const members = [...MODEL_CLASSES.values()].flat();
  assert.equal(new Set(members).size, members.length);
  for (const { id } of MODEL_REGISTRY.filter((m) => m.id !== "openrouter/auto"))
    assert.ok(members.includes(id), `${id} has no class`);
  assert.deepEqual(MODEL_CLASSES.get("claude-opus-latest"), [
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
  ]);
  assert.deepEqual(MODEL_CLASSES.get("gpt-sol-latest"), ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"]);
  assert.equal(modelDisplayName("gpt-sol-ultrafast-latest"), "GPT Sol · Ultrafast (6× cost)");
  assert.equal(modelDisplayName("claude-fable-latest"), "Claude Fable");
});

test("a class resolves to its newest member, including through a ChatGPT subscription", () => {
  assert.equal(getRequiredModel("claude-opus-latest").id, "claude-opus-5-5");
  assert.equal(getRequiredModel("codex/gpt-sol-latest").id, "codex/gpt-6.2-sol");
  assert.equal(modelClassMembers("codex/gpt-luna-latest")?.[0], "codex/gpt-6-luna");
  assert.equal(modelSupportsFastMode("gpt-sol-latest"), true);
  assert.ok(fastModeModelIds().includes("gpt-sol-latest"));
  assert.equal(modelServiceable("gpt-luna-latest", onlyProvider("anthropic")), false);
  assert.equal(
    modelServiceable("gpt-luna-latest", { ...onlyProvider("anthropic"), modelIds: new Set(["gpt-5.6-luna"]) }),
    true,
  );
});

test("auxiliary models come from the configured base model's own provider", () => {
  assert.equal(
    auxiliaryModelFor("claude-opus-latest"),
    "claude-haiku-latest",
    "the deployment default resolves an Anthropic auxiliary",
  );
  assert.equal(auxiliaryModelFor("claude-opus-5-5"), "claude-haiku-latest");
  assert.equal(auxiliaryModelFor("claude-opus-4-8"), "claude-haiku-latest");
  assert.equal(auxiliaryModelFor("claude-fable-5-1"), "claude-haiku-latest");
  assert.equal(auxiliaryModelFor("claude-fable-5"), "claude-haiku-latest");
  assert.equal(
    auxiliaryModelFor("gpt-5.6-sol"),
    "gpt-luna-latest",
    "an OpenAI deployment gets an OpenAI auxiliary, never Haiku",
  );
  assert.equal(auxiliaryModelFor("gpt-5.6-terra"), "gpt-luna-latest");
});

test("the Anthropic auxiliary is resolvable by provider, so Anthropic-only surfaces keep working", () => {
  assert.equal(auxiliaryModelForProvider("anthropic"), "claude-haiku-latest");
  assert.equal(auxiliaryModelForProvider("openai"), "gpt-luna-latest");
  assert.equal(auxiliaryModelForProvider("nope"), undefined);
});

test("auxiliary selection falls back to the base model when its provider has no cheaper sibling", () => {
  assert.equal(
    auxiliaryModelFor("openrouter/auto"),
    "openrouter/auto",
    "the only OpenRouter entry is its own auxiliary",
  );
  assert.equal(
    auxiliaryModelFor("claude-not-a-real-model"),
    "claude-not-a-real-model",
    "an unresolvable base is returned untouched",
  );
});

test("an auxiliary is never less serviceable than the base model it was derived from", () => {
  const providerSets = [
    { anthropic: true, openai: false, openrouter: false },
    { anthropic: false, openai: true, openrouter: false },
    { anthropic: false, openai: false, openrouter: true },
    { anthropic: false, openai: false, openrouter: false },
  ];
  for (const m of SELECTABLE_BASE_MODELS) {
    const auxiliary = auxiliaryModelFor(m.id);
    assert.equal(
      getRequiredModel(auxiliary).provider,
      getRequiredModel(m.id).provider,
      `${m.id} resolved a cross-provider auxiliary (${auxiliary})`,
    );
    for (const providers of providerSets) {
      assert.equal(
        modelServiceable(auxiliary, providers),
        modelServiceable(m.id, providers),
        `${m.id} -> ${auxiliary} changed serviceability under ${JSON.stringify(providers)}`,
      );
    }
  }
});

test("context token budget is half of each model's real input room", () => {
  const fable51 = getRequiredModel("claude-fable-5-1");
  assert.equal(fable51.contextWindow, 1_000_000);
  assert.equal(fable51.maxTokens, 128_000);
  assert.deepEqual(fable51.cost, {
    input: 10,
    output: 50,
    cacheRead: 0.25,
    cacheWrite: 12.5,
    tiers: undefined,
  });
  assert.equal(contextTokenBudgetForModel("claude-fable-5-1"), 150_000, "a 1M window is capped, not halved");
  assert.equal(contextTokenBudgetForModel("claude-fable-5-1", 40_000), 40_000, "an org ceiling lowers the cap");
  assert.equal(contextTokenBudgetForModel("claude-fable-5-1", 1_000_000), 436_000, "and never exceeds half the room");
  const opus55 = getRequiredModel("claude-opus-5-5");
  assert.equal(opus55.contextWindow, 1_000_000);
  assert.equal(opus55.maxTokens, 128_000);
  assert.equal(String(opus55.provider), "anthropic");
  assert.deepEqual(opus55.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, tiers: undefined });
  assert.equal(contextTokenBudgetForModel("claude-opus-5-5"), 150_000);
  const sonnet55 = getRequiredModel("claude-sonnet-5-5");
  assert.equal(sonnet55.contextWindow, 1_000_000);
  assert.equal(sonnet55.maxTokens, 128_000);
  assert.deepEqual(sonnet55.cost, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: undefined });
  const haiku55 = getRequiredModel("claude-haiku-5-5");
  assert.equal(haiku55.contextWindow, 1_000_000);
  assert.equal(haiku55.maxTokens, 128_000);
  assert.deepEqual(haiku55.cost, {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  });
  assert.equal(contextTokenBudgetForModel("claude-haiku-5-5"), 150_000);
  assert.equal(getRequiredModel("claude-fable-5").contextWindow, 1_000_000);
  assert.equal(contextTokenBudgetForModel("claude-fable-5"), 150_000);
  assert.equal(contextTokenBudgetForModel("gpt-5.6-sol"), 150_000);
  assert.equal(contextTokenBudgetForModel("claude-not-a-real-model"), undefined);
  for (const m of SELECTABLE_BASE_MODELS) {
    const budget = contextTokenBudgetForModel(m.id);
    assert.ok(budget !== undefined && budget >= 60_000, `${m.id} budget ${budget} suspiciously small`);
    assert.ok(budget <= 150_000, `${m.id} budget ${budget} exceeds the cap`);
  }
});

test("personal models retain canonical endpoints when org endpoints are overridden", () => {
  const ids = ["claude-opus-5", "gpt-5.6-sol", "gpt-6-astra"];
  const canonical = new Map(ids.map((id) => [id, getRequiredModel(id).baseUrl]));
  setProviderBaseUrls({ anthropic: "https://org.invalid/anthropic", openai: "https://org.invalid/openai" });
  try {
    for (const id of ids) {
      assert.match(getRequiredModel(id).baseUrl, /^https:\/\/org\.invalid\//);
      assert.equal(getRequiredModel(id, false).baseUrl, canonical.get(id));
      assert.equal(resolveModel(id, false)?.baseUrl, canonical.get(id));
    }
  } finally {
    setProviderBaseUrls({});
  }
});

test("registered OpenAI clones retain exact model identity on the Codex subscription transport", () => {
  for (const id of [
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
  ]) {
    const api = getRequiredModel(id);
    const subscription = getRequiredModel(codexSubscriptionModelId(id));
    assert.equal(subscription.id, `codex/${id}`);
    assert.equal(subscription.provider, "openai-codex");
    assert.equal(subscription.api, "openai-codex-responses");
    assert.equal(subscription.baseUrl, getRequiredModel("codex/gpt-5.6-sol").baseUrl);
    assert.equal(subscription.contextWindow, api.contextWindow);
    assert.equal(subscription.maxTokens, api.maxTokens);
    assert.deepEqual(subscription.cost, api.cost);
    assert.ok(fastModeModelIds().includes(subscription.id), subscription.id);
  }
  assert.equal(modelSupportsFastMode("codex/gpt-6.2-sol-ultrafast"), false);
  assert.equal(resolveModel("codex/claude-opus-5"), undefined);
  assert.equal(resolveModel("codex/unregistered-model"), undefined);
});

test("gpt-6.1-terra pricing, context and fast mode match OpenAI's model page", () => {
  const terra = getRequiredModel("gpt-6.1-terra");
  assert.equal(terra.contextWindow, 1_050_000);
  assert.equal(terra.maxTokens, 128_000);
  assert.equal(modelSupportsFastMode("gpt-6.1-terra"), true);
  assert.deepEqual(
    {
      input: terra.cost.input,
      output: terra.cost.output,
      cacheRead: terra.cost.cacheRead,
      cacheWrite: terra.cost.cacheWrite,
    },
    { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  );
});

test("Fable 5.2 always thinks adaptively and offers fast mode", () => {
  const fable52 = getRequiredModel("claude-fable-5-2");
  assert.equal(fable52.thinkingLevelMap?.off, null);
  assert.equal((fable52.compat as { forceAdaptiveThinking?: boolean }).forceAdaptiveThinking, true);
  assert.equal(modelSupportsFastMode("claude-fable-5-2"), true);
});
