import test from "node:test";
import assert from "node:assert/strict";
import { createModelRoutes } from "../src/model/model-route.ts";
import { moveGatewayDefaultsToProvider } from "../src/model/own-provider-defaults.ts";
import { auxiliaryModelForProvider, defaultModelForProvider } from "../src/model/pi-models.ts";
import type { ScopedConfigStore } from "../src/resolution/config-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";

const claude = defaultModelForProvider("anthropic")!;
const gpt = defaultModelForProvider("openai")!;
const routes = (own: string[]) =>
  createModelRoutes({
    defaultModelId: claude,
    modelGateway: {
      name: "Acme Labs",
      url: "http://gateway.invalid",
      apiKey: "k",
      apiKeyHeader: "x-api-key",
      models: { [claude]: claude },
    },
    resolveProviderKeys: async () => Object.fromEntries(own.map((p) => [p, `${p}-key`])),
    ownProviders: async () => new Set(own),
  });
const summary = (r: { modelId: string; billing: string }) => [r.modelId, r.billing];

test("once a provider key is saved, company routes never bill the gateway and move other providers' models onto the key", () =>
  withTenant(TEST_TENANT, async () => {
    assert.deepEqual(summary(await routes([]).route(claude)), [claude, "model_gateway"]);
    assert.deepEqual(summary(await routes(["anthropic"]).route(claude)), [claude, "org_key"]);
    assert.deepEqual(summary(await routes(["openai"]).route(claude)), [gpt, "org_key"]);
    assert.deepEqual(summary((await routes(["openai"]).utility(claude))!), [
      auxiliaryModelForProvider("openai"),
      "org_key",
    ]);
    assert.equal(await routes(["openai"]).companyGateway(), undefined);
    assert.deepEqual(summary(await routes(["openai"]).route(claude, { anthropic: "mine" })), [
      claude,
      "personal_account",
    ]);
  }));

test("each route names the gateway, key or subscription that pays for it", () =>
  withTenant(TEST_TENANT, async () => {
    const source = async (own: string[], personal?: Record<string, string>) =>
      (await routes(own).route(claude, personal)).source;
    assert.equal(await source([]), "Acme Labs");
    assert.equal(await source(["openai"]), "Company OpenAI key");
    assert.equal(await source([], { anthropic: "mine" }), "Personal Anthropic key");
    assert.equal(await source([], { anthropic: "sk-ant-oat01-mine" }), "Personal Claude subscription");
    assert.deepEqual(await routes(["anthropic"]).companyPayers([claude]), {
      [claude]: { billing: "org_key", source: "Company Anthropic key" },
    });
  }));

test("saving a key for another provider moves the defaults that ran on the gateway", async () => {
  const store = new Map<string, { modelId: string }>([
    ["fallback", { modelId: claude }],
    ["cron", { modelId: gpt }],
  ]);
  const config = {
    getRuntimeSelectionDurable: async () => store.get("base") ?? null,
    setRuntimeSelection: async (_: string, s: { modelId: string }) => void store.set("base", s),
    getPurposeRuntimeDurable: async (p: string) => store.get(p),
    setPurposeRuntime: async (p: string, s: { modelId: string }) => void store.set(p, s),
  } as unknown as ScopedConfigStore;
  const moved = await withTenant(TEST_TENANT, () =>
    moveGatewayDefaultsToProvider(config, routes(["openai"]), "openai", "org:o"),
  );
  assert.deepEqual(moved, [
    { setting: "base-model", label: "Base model", from: claude, to: gpt },
    { setting: "fallback-runtime", label: "Fallback model", from: claude, to: gpt },
  ]);
  assert.equal(store.get("cron")?.modelId, gpt);
});
