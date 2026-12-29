import { applyRuntimeOptions } from "./runtime-fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultModelValue,
  getModelOptions,
  modelOptionFor,
  modelPickValue,
  runtimeModelOptions,
  transcriptModel,
} from "../src/model-options.ts";
import { modelLoadoutOptions } from "../src/composer-loadout.ts";
import { cacheRuntimeConfig, getRuntimeConfig } from "../src/runtime-config-cache.ts";
import { metadata } from "./model-metadata.ts";

const catalog = { future: metadata("future", "Future API Model"), custom: metadata("custom", "Custom", "gateway") };

test("server metadata controls picker labels, geometry, price, order and effective selection", async () => {
  await applyRuntimeOptions("scope:a", ["custom", "future", "custom"], { modelId: "future" }, catalog);
  assert.deepEqual(
    getModelOptions("scope:a").map((m) => m.value),
    ["custom", "future"],
  );
  assert.equal(defaultModelValue("scope:a"), "future");
  const model = getModelOptions("scope:a")[1]!;
  assert.equal(model.label, "Future API Model");
  assert.equal(model.model.contextWindow, 98765);
  assert.deepEqual(model.model.cost, catalog.future.cost);
  assert.equal(model.model.baseUrl, "");
});

test("empty, unknown and missing-metadata lists stay empty", async () => {
  for (const options of [
    runtimeModelOptions([], catalog),
    runtimeModelOptions(["future"]),
    runtimeModelOptions(["unknown"], catalog),
  ])
    assert.deepEqual(options, []);
  await applyRuntimeOptions("scope:empty", [], { modelId: "future" }, catalog);
  assert.deepEqual(getModelOptions("scope:empty"), []);
  assert.equal(defaultModelValue("scope:empty"), "future");
  assert.equal(transcriptModel("scope:empty"), undefined);
});

test("scopes retain independent choices and an unloaded scope does not borrow another policy", async () => {
  await applyRuntimeOptions("scope:a", ["future"], { modelId: "future" }, catalog);
  await applyRuntimeOptions("scope:b", ["custom"], { modelId: "custom" }, catalog);
  assert.equal(defaultModelValue("scope:a"), "future");
  assert.equal(defaultModelValue("scope:b"), "custom");
  assert.deepEqual(getModelOptions("scope:new"), []);
});

test("OpenRouter and custom provider metadata retains provider grouping", async () => {
  const models = { "vendor/new": metadata("vendor/new", "Vendor: New", "openrouter"), custom: catalog.custom };
  const options = runtimeModelOptions(Object.keys(models), models);
  assert.deepEqual(
    options.map((m) => m.groupLabel),
    ["Vendor", "Gateway"],
  );
});

test("deleted selection retains identity and transcript rendering does not borrow a replacement", async () => {
  await applyRuntimeOptions("scope:deleted", ["custom"], { modelId: "future" }, catalog);
  assert.equal(defaultModelValue("scope:deleted"), "future");
  assert.equal(transcriptModel("scope:deleted"), undefined);
  assert.deepEqual(
    getModelOptions("scope:deleted").map((model) => model.value),
    ["custom"],
  );
  await applyRuntimeOptions("scope:deleted", ["custom"], { modelId: "custom" }, catalog);
  assert.equal(defaultModelValue("scope:deleted"), "custom");
  assert.equal(transcriptModel("scope:deleted")?.id, "custom");
});

test("gateway choices display model names and brands without changing serving identity", () => {
  const cases = [
    ["anthropic/claude-sonnet-5", "Sonnet 5", "anthropic", "Anthropic"],
    ["anthropic/claude-fable-5-1", "Fable 5.1", "anthropic", "Anthropic"],
    ["openai/gpt-6-astra", "GPT-6 Astra", "openai", "OpenAI"],
    ["openai/gpt-5.6-terra", "GPT-5.6 Terra", "openai", "OpenAI"],
    ["openai/gpt-5.6-1", "GPT-5.6 1", "openai", "OpenAI"],
    ["gemini/gemini-3.8-flash", "Gemini 3.8 Flash", "google", "Google"],
  ];
  for (const [route, label, provider, group] of cases) {
    const id = `gateway/${route}`;
    const data = metadata(id!, route!, "qm:gateway");
    const [option] = runtimeModelOptions([id], { [id]: data });
    assert.equal(option?.label, label);
    assert.equal(option?.buttonLabel, label);
    assert.equal(option?.displayProvider, provider);
    assert.equal(option?.groupLabel, group);
    assert.equal(option?.value, id);
    assert.equal(option?.model.provider, "qm:gateway");
    assert.equal(option?.model.id, id);
    assert.deepEqual(option?.model.cost, data.cost);
  }
});

test("gateway display preserves explicit labels and leaves unknown families alone", () => {
  const id = "gateway/anthropic/claude-sonnet-5";
  const custom = { ...metadata(id, "Writing model", "qm:gateway"), buttonLabel: "Writer" };
  const unknownId = "gateway/vendor/special-model";
  const unknown = metadata(unknownId, "Special", "qm:gateway");
  const [knownOption, unknownOption] = runtimeModelOptions([id, unknownId], {
    [id]: custom,
    [unknownId]: unknown,
  });
  assert.equal(knownOption?.label, "Writing model");
  assert.equal(knownOption?.buttonLabel, "Writer");
  assert.equal(knownOption?.displayProvider, "anthropic");
  assert.equal(unknownOption?.label, "Special");
  assert.equal(unknownOption?.displayProvider, undefined);
});

test("the same model is offered once per account, and a pick keeps its account when the default moves", async () => {
  await applyRuntimeOptions("scope:accounts", ["future"], { modelId: "future" }, catalog);
  const config = getRuntimeConfig("scope:accounts")!;
  const company = { account: "company" as const, models: ["future", "custom"], modelCatalog: catalog };
  cacheRuntimeConfig("scope:accounts", { ...config, account: "anthropic", otherAccounts: [company] });
  assert.deepEqual(
    modelLoadoutOptions(getModelOptions("scope:accounts"), []).map(({ value, account }) => [value, account]),
    [
      ["future", undefined],
      ["company:future", "company"],
      ["company:custom", "company"],
    ],
  );
  assert.equal(modelOptionFor("company:future", "scope:accounts")?.model.id, "future");
  assert.deepEqual(
    getModelOptions("scope:accounts").map((option) => modelPickValue(option, "scope:accounts")),
    ["anthropic:future", "company:future", "company:custom"],
  );
  cacheRuntimeConfig("scope:accounts", { ...config, account: "company", otherAccounts: [] });
  assert.equal(modelOptionFor("company:future", "scope:accounts")?.value, "future");
  cacheRuntimeConfig("scope:accounts", { ...config, account: "anthropic", otherAccounts: [] });
  assert.equal(modelOptionFor("company:future", "scope:accounts"), undefined);
});
