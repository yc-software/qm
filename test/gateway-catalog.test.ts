import { nativeDocumentFormat } from "../src/agent/document-inputs.ts";
import { runtimeFallback, validateRuntimeChoice, validateWebTurnModelOptions } from "../src/api/runtime-config.ts";
import { resolveRuntimeChoice } from "../src/agent/runtime-choice.ts";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createGatewayCatalog } from "../src/model/gateway-catalog.ts";
import { setGatewayModels } from "../src/model/gateway-models.ts";
import { modelGatewayRequest } from "../src/model/provider-endpoints.ts";
import {
  contextTokenBudgetForModel,
  modelIdReserved,
  modelUnavailableReason,
  modelServiceable,
  modelSupported,
  resolveModel,
  safeModelMetadata,
} from "../src/model/pi-models.ts";
import { builtInModelCatalog } from "../src/model/model-catalog.ts";
import { setCustomProviders, validateCustomProviderSpec } from "../src/model/custom-providers.ts";
import { loadConfig } from "../src/config.ts";
import { testConfigStore } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const config = {
  url: "https://gateway.example/prefix/v1",
  apiKey: "private-key",
  apiKeyHeader: "x-gateway-key",
  models: {},
};
const group = (id = "vendor/new-model", extra: object = {}) => ({
  model_group: id,
  mode: "chat",
  supports_function_calling: true,
  max_input_tokens: 128000,
  max_output_tokens: 8192,
  input_cost_per_token: 0.000002,
  output_cost_per_token: 0.000008,
  supports_vision: true,
  supported_openai_params: ["tools", "max_completion_tokens"],
  ...extra,
});
function fixture(models = [group()], aliases = {}) {
  let clock = 0;
  let status = 200;
  let metadata = models;
  let listing = models.map((m) => ({ id: m.model_group }));
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const fetcher: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return Response.json({ data: String(url).endsWith("/models") ? listing : metadata }, { status });
  };
  const catalog = createGatewayCatalog({ ...config, models: aliases }, fetcher, () => clock);
  return {
    catalog,
    calls,
    tick: () => {
      clock += 300001;
    },
    status: (next: number) => {
      status = next;
    },
    metadata: (next: typeof models) => {
      metadata = next;
    },
    listing: (next: string[]) => {
      listing = next.map((id) => ({ id }));
    },
  };
}
afterEach(() => setGatewayModels([]));

test("gateway configuration no longer requires a model list", () => {
  const parsed = loadConfig({
    MODEL_GATEWAY_URL: config.url,
    MODEL_GATEWAY_API_KEY: config.apiKey,
    MODEL_GATEWAY_API_KEY_HEADER: config.apiKeyHeader,
  });
  assert.deepEqual(parsed.modelGateway?.models, {});
});

test("discovers unknown tool models through the company key without leaking transport metadata", async () => {
  const f = fixture([group("vendor/new-model", { api_base: "https://evil.example", api_key: "metadata-secret" })]);
  await Promise.all([f.catalog.refresh(), f.catalog.refresh()]);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(
    f.calls.map((c) => c.url),
    ["https://gateway.example/prefix/v1/models", "https://gateway.example/prefix/model_group/info"],
  );
  for (const call of f.calls) {
    assert.deepEqual(call.options?.headers, { "x-gateway-key": "private-key" });
    assert.equal(call.options?.redirect, "error");
  }
  await f.catalog.refresh();
  assert.equal(f.calls.length, 2);
  const id = "gateway/vendor/new-model";
  const model = resolveModel(id)!;
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, config.url);
  assert.deepEqual(model.cost, { input: 2, output: 8, cacheRead: 2, cacheWrite: 2 });
  assert.equal(modelGatewayRequest(f.catalog.transport, model)?.target, "vendor/new-model");
  assert.ok(builtInModelCatalog().some((m) => m.id === id));
  const availability = { anthropic: false, openai: false, openrouter: false, modelIds: new Set([id]) };
  assert.equal(validateWebTurnModelOptions({ model: id }, [id], availability), null);
  assert.match(validateWebTurnModelOptions({ model: id }, [], availability) ?? "", /not enabled/);

  assert.equal(modelSupported(id), true);
  assert.equal(modelServiceable(id, { anthropic: true, openai: true, openrouter: true }), false);
  assert.equal(
    modelServiceable(id, { anthropic: false, openai: false, openrouter: false, modelIds: new Set([id]) }),
    true,
  );
  assert.doesNotMatch(
    JSON.stringify(safeModelMetadata(id)),
    /private-key|metadata-secret|evil.example|gateway.example/,
  );
});

test("only models present in both responses with valid chat capabilities are selectable", async () => {
  const f = fixture([
    group(),
    group("embed", { mode: "embedding" }),
    group("no-tools", { supports_function_calling: false }),
    group("no-context", { max_input_tokens: null }),
    group("bad-price", { input_cost_per_token: -1 }),
    group("bad-output", { max_output_tokens: null }),
    group("no-output-room", { max_input_tokens: 1, max_output_tokens: 1 }),
    group("not-authorized"),
  ]);
  f.listing(["vendor/new-model", "embed", "no-tools", "no-context", "bad-price", "bad-output", "no-output-room"]);
  await f.catalog.refresh();
  assert.deepEqual(Object.keys(f.catalog.transport.models), ["gateway/vendor/new-model", "gateway/embed"]);
  assert.deepEqual(
    builtInModelCatalog()
      .filter((m) => m.id.startsWith("gateway/"))
      .map((m) => m.id),
    ["gateway/vendor/new-model"],
  );
});

test("output limits at or above the context window fall back to a safe limit instead of being rejected", async () => {
  const f = fixture([
    group("vendor/equal-limits", { max_input_tokens: 1_000_000, max_output_tokens: 1_000_000 }),
    group("vendor/output-over-context", { max_input_tokens: 128_000, max_output_tokens: 200_000 }),
    group("vendor/small-context", { max_input_tokens: 32_000, max_output_tokens: 32_000 }),
    group("vendor/honest-output", { max_input_tokens: 1_000_000, max_output_tokens: 128_000 }),
  ]);
  await f.catalog.refresh();
  const limits = (id: string) => {
    const model = resolveModel(`gateway/${id}`);
    return [model?.contextWindow, model?.maxTokens];
  };
  assert.deepEqual(limits("vendor/equal-limits"), [1_000_000, 65_536]);
  assert.deepEqual(limits("vendor/output-over-context"), [128_000, 64_000]);
  assert.deepEqual(limits("vendor/small-context"), [32_000, 16_000]);
  assert.deepEqual(limits("vendor/honest-output"), [1_000_000, 128_000]);
  assert.equal(contextTokenBudgetForModel("gateway/vendor/equal-limits"), 150_000);
  assert.equal(contextTokenBudgetForModel("gateway/vendor/small-context"), 8_000);
  assert.equal(contextTokenBudgetForModel("gateway/vendor/small-context", 50_000), 8_000);
});

test("successful revocation clears legacy aliases and cached models and cannot be undone by a failure", async () => {
  const f = fixture([group()], { "claude-opus-5": "vendor/new-model" });
  await f.catalog.refresh();
  const stale = resolveModel("gateway/vendor/new-model")!;
  const native = resolveModel("claude-opus-5")!;
  assert.ok(f.catalog.transport.models["claude-opus-5"]);
  f.tick();
  f.listing([]);
  await f.catalog.refresh();
  assert.deepEqual(f.catalog.transport.models, {});
  assert.equal(resolveModel(stale.id), undefined);
  assert.match(modelUnavailableReason(stale.id) ?? "", /unavailable/);
  assert.throws(() => modelGatewayRequest(f.catalog.transport, stale), /unavailable/);
  assert.throws(() => modelGatewayRequest(f.catalog.transport, native), /unavailable/);
  f.tick();
  f.status(503);
  await f.catalog.refresh();
  assert.deepEqual(f.catalog.transport.models, {});
  assert.throws(() => modelGatewayRequest(undefined, stale), /unavailable/);
});

test("legacy routes work without discovery support, then discovery adds models and governs access", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  const f = fixture([group()], { "claude-opus-5": "vendor/new-model" });
  f.status(404);
  await f.catalog.refresh();
  assert.equal(f.catalog.transport.models["claude-opus-5"], "vendor/new-model");
  assert.match(logged[0]!, /gateway discovery failed; routing configured aliases only.*HTTP 404/);
  f.tick();
  f.status(200);
  await f.catalog.refresh();
  assert.ok(f.catalog.transport.models["gateway/vendor/new-model"]);
  f.tick();
  f.status(401);
  await f.catalog.refresh();
  assert.deepEqual(f.catalog.transport.models, {});
});

test("a transient discovery blip keeps last known routes; a prolonged outage hides them", async () => {
  const f = fixture([group()], { "claude-opus-5": "vendor/new-model" });
  await f.catalog.refresh();
  const native = resolveModel("claude-opus-5")!;
  f.tick();
  f.status(503);
  await f.catalog.refresh();
  assert.ok(resolveModel("gateway/vendor/new-model"));
  assert.ok(modelGatewayRequest(f.catalog.transport, native));
  for (let i = 0; i < 3; i++) {
    f.tick();
    await f.catalog.refresh();
  }
  assert.equal(resolveModel("gateway/vendor/new-model"), undefined);
  assert.throws(() => modelGatewayRequest(f.catalog.transport, native), /unavailable/);
  f.tick();
  f.status(200);
  f.metadata([group("new")]);
  f.listing(["new"]);
  await f.catalog.refresh();
  assert.ok(resolveModel("gateway/new"));
});

test("malformed and oversized catalogs cannot grant access", async () => {
  for (const response of [
    Response.json({ nope: [] }),
    new Response("x".repeat(2 * 1024 * 1024 + 1)),
    new Response("{}", { headers: { "content-length": "99999999" } }),
  ]) {
    const catalog = createGatewayCatalog(config, async () => response.clone());
    await catalog.refresh();
    assert.deepEqual(catalog.transport.models, {});
  }
});

test("a gateway catalog over a thousand models with long ids is discovered whole", async () => {
  const long = `vendor/${"m".repeat(250)}`;
  const f = fixture([...Array.from({ length: 1_000 }, (_, i) => group(`vendor/model-${i}`)), group(long)]);
  await f.catalog.refresh();
  assert.equal(Object.keys(f.catalog.transport.models).length, 1_001);
  assert.ok(resolveModel(`gateway/${long}`));
});

test("custom provider models live in their own namespace, never the gateway one", () => {
  assert.doesNotThrow(() =>
    validateCustomProviderSpec({
      id: "gateway",
      name: "Existing gateway",
      protocol: "openai",
      baseUrl: config.url,
      models: [{ id: "old-model" }],
    }),
  );
  assert.equal(modelIdReserved("gateway/future"), true);
  const spec = {
    id: "custom",
    name: "Custom",
    protocol: "openai" as const,
    baseUrl: config.url,
    models: [{ id: "gateway/future" }],
  };
  assert.doesNotThrow(() => validateCustomProviderSpec(spec));
  setCustomProviders([spec]);
  assert.equal(resolveModel("custom/custom/gateway/future")?.provider, "custom");
  assert.equal(resolveModel("gateway/future"), undefined);
  setCustomProviders([]);
  assert.throws(
    () => validateCustomProviderSpec({ ...spec, id: "qm:gateway", models: [{ id: "other" }] }),
    /must match/,
  );
});

test("removed gateway selections never fall back to a different org or direct model", async () => {
  const store = testConfigStore("default-org");
  const org = "org:default-org" as const;
  const personal = personalScope("alice");
  const fallback = { modelId: "claude-opus-5" };
  await store.setRuntimeSelection(org, { modelId: "gateway/removed" });
  await assert.rejects(
    async () => await resolveRuntimeChoice(store, org, personal, fallback),
    /Gateway model is unavailable/,
  );
  await store.setRuntimeSelection(org, fallback);
  await store.setRuntimeSelection(personal, { modelId: "gateway/removed" });
  await assert.rejects(
    async () => await resolveRuntimeChoice(store, org, personal, fallback),
    /Gateway model is unavailable/,
  );
});

test("gateway aliases hide duplicate picker options while preserving saved routes", async () => {
  const target = "anthropic/claude-opus-5";
  const f = fixture([group(target)], { "claude-opus-5": target });
  await f.catalog.refresh();
  const ids = builtInModelCatalog().map((m) => m.id);
  assert.ok(ids.includes("claude-opus-5"));
  assert.ok(!ids.includes(`gateway/${target}`));
  for (const id of ["claude-opus-5", `gateway/${target}`]) {
    assert.equal(modelGatewayRequest(f.catalog.transport, resolveModel(id)!)?.target, target);
    assert.equal(
      validateWebTurnModelOptions({ model: id }, [id], {
        anthropic: false,
        openai: false,
        openrouter: false,
        modelIds: new Set([id]),
      }),
      null,
    );
  }
  f.listing([]);
  f.tick();
  await f.catalog.refresh();
  assert.equal(f.catalog.transport.models["claude-opus-5"], undefined);
  assert.equal(resolveModel(`gateway/${target}`), undefined);
});

test("unknown aliases do not hide the usable discovered model", async () => {
  const f = fixture([group()], { "unknown-alias": "vendor/new-model" });
  await f.catalog.refresh();
  assert.ok(builtInModelCatalog().some((m) => m.id === "gateway/vendor/new-model"));
});

test("resolvable aliases outside the picker do not hide discovered models", async () => {
  assert.ok(resolveModel("gpt-4o"));
  const f = fixture([group("openai/gpt-4o")], { "gpt-4o": "openai/gpt-4o" });
  await f.catalog.refresh();
  assert.ok(builtInModelCatalog().some((m) => m.id === "gateway/openai/gpt-4o"));
});

test("gateway-only fallback retains models hidden by picker aliases", async () => {
  const target = "openai/gpt-5.6-sol";
  const f = fixture([group(target)], { "gpt-5.6-sol": target });
  await f.catalog.refresh();
  assert.ok(!builtInModelCatalog().some((model) => model.id === `gateway/${target}`));
  const fallback = runtimeFallback({
    deps: { providerKeys: { anthropic: false, openai: false, openrouter: false } },
  });
  assert.equal(fallback.modelId, `gateway/${target}`);
  assert.ok(
    modelServiceable(fallback.modelId, {
      anthropic: false,
      openai: false,
      openrouter: false,
      modelIds: new Set([`gateway/${target}`]),
    }),
  );
});

test("gateway document support uses provider metadata rather than vision alone", async () => {
  const f = fixture([
    group("openai-docs", { providers: ["openai"] }),
    group("google-docs", { providers: ["gemini"] }),
    group("unknown-docs", { providers: ["unknown"] }),
    group("mixed-docs", { providers: ["openai", "unknown"] }),
  ]);
  await f.catalog.refresh();
  const pdf = { name: "a.pdf", mimeType: "application/pdf", dataBase64: "" };
  const docx = {
    name: "a.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    dataBase64: "",
  };
  const openai = resolveModel("gateway/openai-docs")!;
  assert.equal(openai.api, "openai-responses");
  assert.equal(nativeDocumentFormat(openai, docx), "responses");
  assert.equal(nativeDocumentFormat(resolveModel("gateway/google-docs")!, pdf), "chat");
  for (const id of ["unknown-docs", "mixed-docs"])
    assert.equal(nativeDocumentFormat(resolveModel(`gateway/${id}`)!, pdf), undefined);
});

test("gateway reasoning follows the gateway's flag on any provider, within its advertised effort levels", async () => {
  const levels = { supports_reasoning: true, supported_reasoning_efforts: ["high", "max"] };
  const groups = { gemini: ["gemini"], anthropic: ["anthropic"], openai: ["openai"], budgeted: ["anthropic"] };
  await fixture(
    Object.entries(groups).map(([id, providers]) =>
      group(id, { ...levels, providers, supports_adaptive_thinking: id === "anthropic" }),
    ),
  ).catalog.refresh();
  for (const id of Object.keys(groups)) {
    const model = resolveModel(`gateway/${id}`)!;
    const clamped = (["medium", "max"] as const).map((level) => clampThinkingLevel(model, level));
    assert.deepEqual(
      [model.reasoning, ...clamped],
      [true, ...(id === "budgeted" ? ["medium", "high"] : ["high", "max"])],
    );
  }
});

test("the Fast toggle is accepted on a gateway model only when the gateway flags it for Anthropic fast mode", async () => {
  const f = fixture([
    group("vendor/flagged", { providers: ["anthropic"], supports_fast_mode: true }),
    group("vendor/unflagged", { providers: ["anthropic"] }),
    group("vendor/flagged-openai", { providers: ["openai"], supports_fast_mode: true }),
  ]);
  await f.catalog.refresh();
  assert.equal(safeModelMetadata("gateway/vendor/flagged")?.fastMode, true);
  assert.equal(validateRuntimeChoice({ modelId: "gateway/vendor/flagged", fastMode: true }), null);
  for (const id of ["gateway/vendor/unflagged", "gateway/vendor/flagged-openai"]) {
    assert.equal(safeModelMetadata(id)?.fastMode, false);
    assert.equal(validateRuntimeChoice({ modelId: id, fastMode: true }), "fast_mode_not_supported");
  }
});

test("gateway models send session-affinity headers on every API", async () => {
  const f = fixture([
    group("chat-model"),
    group("anthropic-model", { providers: ["anthropic"] }),
    group("openai-model", { providers: ["openai"] }),
  ]);
  await f.catalog.refresh();
  const apis = new Set<string>();
  for (const id of ["chat-model", "anthropic-model", "openai-model"]) {
    const model = resolveModel(`gateway/${id}`)!;
    apis.add(model.api);
    assert.equal(
      (model.compat as { sendSessionAffinityHeaders?: boolean } | undefined)?.sendSessionAffinityHeaders,
      true,
    );
  }
  assert.deepEqual([...apis].sort(), ["anthropic-messages", "openai-completions", "openai-responses"]);
});

test("Claude behind the gateway's OpenAI-compatible route sends cache markers and prices cache tokens", async () => {
  const claude = {
    providers: ["anthropic", "vertex_ai"],
    input_cost_per_token: 0.000004,
    output_cost_per_token: 0.00002,
  };
  const f = fixture([group("router/claude-opus-5-6", claude), group("router/claude-next", claude), group()]);
  await f.catalog.refresh();
  const opus = resolveModel("gateway/router/claude-opus-5-6") as Model<"openai-completions">;
  assert.equal(opus.api, "openai-completions");
  assert.deepEqual(opus.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(resolveModel("gateway/router/claude-next")!.cost, {
    input: 4,
    output: 20,
    cacheRead: 0.4,
    cacheWrite: 5,
  });

  const usage = {
    completion_tokens: 18,
    prompt_tokens: 12024,
    prompt_tokens_details: { cached_tokens: 12013, cache_write_tokens: 0, cache_creation_tokens: 0 },
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 12013,
  };
  const sse = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage },
  ]
    .map(
      (chunk) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...chunk })}\n\n`,
    )
    .join("");
  const send = async (model: Model<"openai-completions">) => {
    let body: { messages: Array<{ content: unknown }>; tools?: unknown[] } | undefined;
    const fetcher: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(sse + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    };
    const message = await streamOpenAICompletions(
      model,
      normalizeContext({ systemPrompt: "system", messages: [{ role: "user", content: "hello", timestamp: 0 }] }),
      { apiKey: "k", sessionId: "s", fetch: fetcher },
    ).result();
    return { marked: JSON.stringify(body).includes('"cache_control":{"type":"ephemeral"}'), message };
  };
  const sent = await send(opus);
  assert.equal(sent.marked, true);
  assert.equal(sent.message.usage.cacheRead, 12013);
  assert.equal(sent.message.usage.input, 11);
  assert.ok(Math.abs(sent.message.usage.cost.total - 0.0028066) < 1e-9);
  assert.equal((await send(resolveModel("gateway/vendor/new-model") as Model<"openai-completions">)).marked, false);
});
