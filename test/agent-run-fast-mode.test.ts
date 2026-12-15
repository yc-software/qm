import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "../src/agent/agent-run.ts";
import { ProviderTurnError } from "../src/core/turn-error.ts";
import { applyTurnEffort } from "../src/agent/turn-effort.ts";
import { createModelRoutes, type ModelRouteOptions } from "../src/model/model-route.ts";
import type { TurnLlmRequestRecord, AgentTurnInput } from "../src/agent/agent.ts";
import { storedItem } from "../src/sessions/items.ts";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { defaultInteractiveThinkingLevel, getRequiredModel, modelSupportsFastMode } from "../src/model/pi-models.ts";
import {
  applyFastSpeed,
  applyThinkingBinding,
  piUsageToCallUsage,
  scaleCost,
  withRequestHeaders,
  FAST_COST_MULTIPLIER,
  wantsFastMode,
} from "../src/model/model-runtime.ts";
import { personalScope } from "../src/types.ts";

test("modelSupportsFastMode allows only the documented direct Opus ids", () => {
  for (const id of ["claude-opus-5-5", "claude-opus-5"]) {
    assert.equal(modelSupportsFastMode(id), true, `${id} should support fast mode`);
  }
  for (const id of [
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-opus-4.8",
    "anthropic/claude-opus-4.8-fast",
    "",
    undefined,
  ]) {
    assert.equal(modelSupportsFastMode(id as string | undefined), false, `${String(id)} must not support fast mode`);
  }
});

test('applyFastSpeed injects service_tier:"priority" for OpenAI-API models', () => {
  const on = { model: "gpt-5.6-sol", input: [] } as Record<string, unknown>;
  applyFastSpeed(on, true, "openai-responses");
  assert.equal(on.service_tier, "priority");
  assert.equal("speed" in on, false, "no Anthropic speed field on an OpenAI request");

  const off = { model: "gpt-5.6-sol", input: [] } as Record<string, unknown>;
  applyFastSpeed(off, false, "openai-responses");
  assert.equal("service_tier" in off, false);
});

test("modelSupportsFastMode covers the GPT-5.6 family (priority tier)", () => {
  for (const id of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
    assert.equal(modelSupportsFastMode(id), true, id);
  }
});

test("scaleCost doubles OpenAI per-token rates for fast mode", () => {
  const scaled = scaleCost({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }, FAST_COST_MULTIPLIER);
  assert.deepEqual(scaled, { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 });
});

test('applyFastSpeed injects speed:"fast" into the body only when fast is requested', () => {
  const on = { model: "claude-opus-5", messages: [] } as Record<string, unknown>;
  assert.equal(applyFastSpeed(on, true), on, "returns the same object (in-place mutation)");
  assert.equal(on.speed, "fast");

  const off = { model: "claude-opus-5", messages: [] } as Record<string, unknown>;
  applyFastSpeed(off, false);
  applyFastSpeed(off, undefined);
  assert.equal("speed" in off, false, "no speed field on a non-fast turn");
});

test("applyFastSpeed never throws on non-object payloads", () => {
  assert.doesNotThrow(() => applyFastSpeed(undefined, true));
  assert.doesNotThrow(() => applyFastSpeed(null, true));
  assert.doesNotThrow(() => applyFastSpeed("raw", true));
});

test("defaultInteractiveThinkingLevel keeps human turns light by provider", () => {
  assert.equal(defaultInteractiveThinkingLevel({ provider: "anthropic", api: "anthropic-messages" }), "low");
  assert.equal(defaultInteractiveThinkingLevel({ provider: "openai", api: "openai-responses" }), "auto");
});

test("fast mode requires an explicit opt-in on a supported model", () => {
  assert.equal(wantsFastMode(undefined, "claude-opus-5"), false);
  assert.equal(wantsFastMode(false, "claude-opus-5"), false);
  assert.equal(wantsFastMode(true, "claude-opus-5"), true);
  assert.equal(wantsFastMode(true, "claude-sonnet-5"), false);
});

test("auto resets a reused Anthropic session to its interactive default", () => {
  const session = {
    state: {
      model: { provider: "anthropic", api: "anthropic-messages" },
      thinkingLevel: "high",
    },
    setThinkingLevel(level: string) {
      this.state.thinkingLevel = level;
    },
  };
  applyTurnEffort(session as never, "auto");
  assert.equal(session.state.thinkingLevel, "low");
});

const ASTRA = getRequiredModel("gpt-6-astra", false) as Model<Api>;
const SOL_61 = getRequiredModel("gpt-6.1-sol", false) as Model<Api>;
const OPUS_55 = getRequiredModel("claude-opus-5-5", false);
const SONNET_55 = getRequiredModel("claude-sonnet-5-5", false);
const HAIKU_55 = getRequiredModel("claude-haiku-5-5", false);
const OPUS = getRequiredModel("claude-opus-5", false) as Model<Api>;
const ASTRA_TOKENS = { input: 10_000, output: 2_000, cacheRead: 50_000, cacheWrite: 4_000, totalTokens: 66_000 };

function assertUsd(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected $${expected}, recorded $${actual}`);
}

const pricingCases: Array<[string, Model<Api>, Partial<Usage>, number]> = [
  ["mixed tokens", ASTRA, ASTRA_TOKENS, 0.3],
  ["cache reads", ASTRA, { cacheRead: 100_000 }, 0.1],
  ["cache writes", ASTRA, { cacheWrite: 8_000 }, 0.1],
  ["high-input boundary", ASTRA, { input: 272_000 }, 2.72],
  ["high-input tier", ASTRA, { input: 300_000 }, 6],
  ["GPT-6.1 Sol mixed tokens", SOL_61, ASTRA_TOKENS, 0.055],
  ["GPT-6.1 Sol cache reads at 5% of input", SOL_61, { cacheRead: 100_000 }, 0.01],
  ["GPT-6.1 Sol high-input tier", SOL_61, { input: 300_000 }, 1.2],
  [
    "mixed 1h writes",
    OPUS,
    { input: 10_000, output: 1_000, cacheRead: 40_000, cacheWrite: 16_000, cacheWrite1h: 8_000 },
    0.225,
  ],
  [
    "Opus 5.5 mixed tokens and cache durations",
    OPUS_55,
    { input: 10_000, output: 1_000, cacheRead: 40_000, cacheWrite: 16_000, cacheWrite1h: 8_000 },
    0.172,
  ],
  ["Opus 5.5 cache reads", OPUS_55, { cacheRead: 100_000 }, 0.02],
  ["Opus 5.5 1h writes", OPUS_55, { cacheWrite: 4_000, cacheWrite1h: 4_000 }, 0.032],
  ["Sonnet 5.5 1h writes", SONNET_55, { cacheWrite: 4_000, cacheWrite1h: 4_000 }, 0.016],
  [
    "Haiku 5.5 short prompt",
    HAIKU_55,
    { input: 10_000, output: 1_000, cacheRead: 40_000, cacheWrite: 16_000, cacheWrite1h: 8_000 },
    0.0045,
  ],
  ["Haiku 5.5 prompt at the 100k boundary", HAIKU_55, { input: 100_000 }, 0.01],
  [
    "Haiku 5.5 long-prompt tier counts cached input",
    HAIKU_55,
    { input: 10_000, output: 1_000, cacheRead: 90_000, cacheWrite: 16_000, cacheWrite1h: 8_000 },
    0.025,
  ],
  ["all 1h writes", OPUS, { cacheWrite: 4_000, cacheWrite1h: 4_000 }, 0.04],
  ["clamped 1h writes", OPUS, { cacheWrite: 4_000, cacheWrite1h: 40_000 }, 0.04],
];
for (const [name, model, usage, standard] of pricingCases) {
  test(`pricing doubles each component exactly once: ${name}`, () => {
    assertUsd(piUsageToCallUsage(usage, model, true, undefined)!.costUsd, standard * FAST_COST_MULTIPLIER);
  });
}

test("normalization ignores provider pricing, preserves tokens and never mutates usage or the model", () => {
  const card = structuredClone(ASTRA.cost);
  for (const factor of [1, 2, 0.5]) {
    const usage = {
      ...ASTRA_TOKENS,
      reasoning: 900,
      cost: {
        input: 0.1 * factor,
        output: 0.1 * factor,
        cacheRead: 0.05 * factor,
        cacheWrite: 0.05 * factor,
        total: 0.3 * factor,
      },
    };
    const snapshot = structuredClone(usage);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { costUsd, ...tokens } = piUsageToCallUsage(usage, ASTRA, true, undefined)!;
      assertUsd(costUsd, 0.6);
      assert.deepEqual(tokens, ASTRA_TOKENS);
    }
    assert.deepEqual(usage, snapshot);
  }
  assert.deepEqual(ASTRA.cost, card);
});

const HAIKU = getRequiredModel("claude-haiku-4-5", false) as Model<Api>;
const BINDING_BETA = "thinking-binding-controls-2026-08-01";

test("request headers preserve rates and existing beta headers", () => {
  for (const model of [ASTRA, OPUS, OPUS_55]) {
    const snapshot = structuredClone(model);
    assert.deepEqual(withRequestHeaders(model, true, true).cost, snapshot.cost);
    assert.deepEqual(model, snapshot);
  }
  assert.equal(
    withRequestHeaders(OPUS, true, true).headers?.["anthropic-beta"],
    `${BINDING_BETA},fast-mode-2026-02-01`,
  );
  assert.equal(
    withRequestHeaders({ ...OPUS, headers: { "anthropic-beta": "prior-beta" } }, true, true).headers?.[
      "anthropic-beta"
    ],
    `prior-beta,${BINDING_BETA},fast-mode-2026-02-01`,
  );
});

test("adaptive-thinking Claude requests opt into thinking binding controls", () => {
  assert.equal(withRequestHeaders(OPUS, true, false).headers?.["anthropic-beta"], BINDING_BETA);
  assert.equal(withRequestHeaders(OPUS, false, true).headers?.["anthropic-beta"], BINDING_BETA);
  assert.equal(withRequestHeaders(ASTRA, true, false).headers?.["anthropic-beta"], undefined);
  assert.equal(withRequestHeaders(HAIKU, true, false).headers?.["anthropic-beta"], undefined);
  assert.equal(withRequestHeaders(HAIKU, true, true).headers?.["anthropic-beta"], "fast-mode-2026-02-01");
});

test("applyThinkingBinding sets drop_block only on adaptive requests that carry the beta header", () => {
  const bound = withRequestHeaders(OPUS, true, true);
  const adaptive = { thinking: { type: "adaptive", display: "summarized" } } as Record<string, unknown>;
  assert.equal(applyThinkingBinding(adaptive, bound), adaptive);
  assert.deepEqual(adaptive.thinking, {
    type: "adaptive",
    display: "summarized",
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  });
  const budget = { thinking: { type: "enabled", budget_tokens: 2048 } } as Record<string, unknown>;
  applyThinkingBinding(budget, bound);
  assert.deepEqual(budget.thinking, { type: "enabled", budget_tokens: 2048 });
  const disabled = { thinking: { type: "disabled" } } as Record<string, unknown>;
  applyThinkingBinding(disabled, bound);
  assert.deepEqual(disabled.thinking, { type: "disabled" });
  const unbound = { thinking: { type: "adaptive" } } as Record<string, unknown>;
  applyThinkingBinding(unbound, OPUS);
  applyThinkingBinding(unbound, withRequestHeaders(HAIKU, true, true));
  assert.deepEqual(unbound.thinking, { type: "adaptive" });
  const none = { messages: [] } as Record<string, unknown>;
  applyThinkingBinding(none, bound);
  assert.equal("thinking" in none, false);
  assert.doesNotThrow(() => applyThinkingBinding(undefined, bound));
});

test("normalization handles absent usage, missing token fields and an unknown model", () => {
  assert.equal(piUsageToCallUsage(undefined, ASTRA, true, undefined), null);
  assert.deepEqual(piUsageToCallUsage({ totalTokens: 500 }, ASTRA, true, undefined), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 500,
    costUsd: 0,
  });
  const usage = { ...ASTRA_TOKENS, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.3 } };
  assert.deepEqual(piUsageToCallUsage(usage, undefined, true, undefined), { ...ASTRA_TOKENS, costUsd: 0.3 });
  assert.equal(piUsageToCallUsage({}, undefined, undefined, undefined)!.costUsd, 0);
});

function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((e) => `event: ${e.type as string}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function responsesReply(text: string, usage: Record<string, unknown>, serviceTier?: string): Response {
  const item = {
    id: "msg_astra",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return sse([
    { type: "response.created", response: { id: "resp_astra", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_astra",
        status: "completed",
        output: [item],
        usage,
        ...(serviceTier ? { service_tier: serviceTier } : {}),
      },
    },
  ]);
}

const ANTHROPIC_MESSAGE = { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude" };

function anthropicReply(
  text: string,
  usage: Record<string, unknown>,
  stopReason = "end_turn",
  drops: unknown[] = [],
): Response {
  return sse([
    {
      type: "message_start",
      message: { ...ANTHROPIC_MESSAGE, usage, input_transformations: drops },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason },
      usage: { output_tokens: usage.output_tokens as number },
    },
    { type: "message_stop" },
  ]);
}

const ASTRA_WIRE_USAGE = {
  input_tokens: 64_000,
  input_tokens_details: { cached_tokens: 50_000, cache_write_tokens: 4_000 },
  output_tokens: 2_000,
  total_tokens: 66_000,
};
const ANTHROPIC_WIRE_USAGE = {
  input_tokens: 10_000,
  output_tokens: 1_000,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

async function runTurn(
  sessionId: string,
  modelId: string,
  fastMode: boolean,
  respond: (payload: Record<string, unknown>, index: number) => Response,
  gateway = false,
  extra: ModelRouteOptions = {},
): Promise<{ rows: TurnLlmRequestRecord[]; payloads: Array<Record<string, unknown>>; betas: Array<string | null> }> {
  const rows: TurnLlmRequestRecord[] = [];
  const payloads: Array<Record<string, unknown>> = [];
  const betas: Array<string | null> = [];
  const agent = createAgent({
    routes: createModelRoutes({
      apiKey: "sk-anthropic-test",
      openaiApiKey: "sk-openai-test",
      ...(gateway
        ? {
            modelGateway: {
              url: "https://gateway.example/v1",
              apiKey: "sk-gateway-test",
              apiKeyHeader: "x-gateway-key",
              models: {
                "gpt-6-astra": "openai/gpt-6-astra",
                "gpt-6-astra-ultrafast": "openai/gpt-6-astra",
                "gpt-6.1-sol-ultrafast": "openai/gpt-6.1-sol",
                "gpt-6.2-sol-ultrafast": "openai/gpt-6.2-sol",
                "gpt-6.2-astra-ultrafast": "openai/gpt-6.2-astra",
                "claude-sonnet-5": "anthropic/claude-sonnet-5",
                "claude-fable-5-2": "anthropic/claude-fable-5-2",
              },
            },
          }
        : {}),
      ...extra,
    }),
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    payloads.push(payload);
    betas.push(new Headers(init?.headers).get("anthropic-beta"));
    return respond(payload, payloads.length - 1);
  }) as typeof globalThis.fetch;
  let seq = 0;
  try {
    await agent.runTurn({
      session: { id: sessionId } as AgentTurnInput["session"],
      input: "price this turn",
      systemPrompt: "BASE",
      history: [],
      tools: {} as AgentTurnInput["tools"],
      scopeLabel: personalScope("tester") as AgentTurnInput["scopeLabel"],
      orgScopeId: "org:test" as AgentTurnInput["orgScopeId"],
      runtime: { modelId, fastMode },
      ...(!gateway && modelId === ASTRA.id ? { providerKeys: { openai: "sk-openai-direct" } } : {}),
      emit: async (item) => storedItem(item, { sessionId, seq: seq++, createdAt: Date.now() }),
      recordModelCall: () => {},
      recordLlmRequest: (rec: TurnLlmRequestRecord) => {
        rows.push(rec);
      },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  return { rows, payloads, betas };
}

for (const [name, gateway, fastMode, expected, echoedTier] of [
  ["gateway fast without tier echo", true, true, 0.6],
  ["direct key fast with tier echo", false, true, 0.6],
  ["gateway standard", true, false, 0.3],
  ["direct standard with priority default", false, false, 0.6, "priority"],
  ["direct standard with flex default", false, false, 0.15, "flex"],
  ["direct standard with priority default reported as fast", false, false, 0.6, "fast"],
  ["direct fast served at standard", false, true, 0.3, "default"],
] as const) {
  test(`Astra records the billed price: ${name}`, async () => {
    const { rows, payloads } = await runTurn(
      name.replaceAll(" ", "-"),
      ASTRA.id,
      fastMode,
      (payload) =>
        responsesReply(
          "priced",
          ASTRA_WIRE_USAGE,
          echoedTier ?? (gateway ? undefined : (payload.service_tier as string)),
        ),
      gateway,
    );
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0]?.service_tier, fastMode ? "priority" : undefined);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.transport?.billing, gateway ? "model_gateway" : "personal_account");
    const { costUsd, ...tokens } = rows[0]!.usage!;
    assertUsd(costUsd, expected);
    assert.deepEqual(tokens, ASTRA_TOKENS);
  });
}

test("an OpenRouter turn records the cost OpenRouter reports", async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { content: "priced" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 200, cost: 0.0123 } },
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify({ id: "gen-1", ...c })}\n\n`).join("") + "data: [DONE]\n\n";
  const { rows } = await runTurn("openrouter-billed", "openrouter/auto", false, () => new Response(body), false, {
    openrouterApiKey: "sk-openrouter-test",
  });
  assert.equal(rows[0]!.usage!.costUsd, 0.0123);
});

test("an unsupported fast-mode request records the standard price", async () => {
  const { rows, payloads, betas } = await runTurn("sonnet-fast-ineligible", "claude-sonnet-5", true, () =>
    anthropicReply("standard", ANTHROPIC_WIRE_USAGE),
  );
  assert.equal(payloads.length, 1);
  assert.equal("speed" in payloads[0]!, false);
  assert.equal(betas[0], BINDING_BETA);
  assert.deepEqual((payloads[0]!.thinking as { block_binding?: unknown }).block_binding, {
    prefix_mismatch_behavior: "drop_block",
  });
  assert.equal(rows.length, 1);
  assertUsd(rows[0]!.usage!.costUsd, 0.03);
});

test("gateway-routed Claude requests carry the binding beta and drop_block but never the fast-mode beta, and log drops", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const dropped = { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" };
  const { payloads, betas } = await runTurn(
    "fable-gateway-bound",
    "claude-fable-5-2",
    true,
    () => anthropicReply("routed", ANTHROPIC_WIRE_USAGE, "end_turn", [dropped, dropped]),
    true,
  );
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments[0]).filter((l) => String(l).includes("input_transformations")),
    [
      "[pi] input_transformations session=fable-gateway-bound model=claude-fable-5-2 thinking_dropped/prefix_binding_mismatch=2 first=messages.1.content.0",
    ],
  );
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]?.model, "anthropic/claude-fable-5-2");
  assert.deepEqual(
    betas[0]?.split(",").filter((b) => b !== "interleaved-thinking-2025-05-14"),
    [BINDING_BETA],
  );
  assert.deepEqual((payloads[0]!.thinking as { block_binding?: unknown }).block_binding, {
    prefix_mismatch_behavior: "drop_block",
  });
  const openai = await runTurn(
    "astra-gateway-unbound",
    ASTRA.id,
    false,
    () => responsesReply("routed", ASTRA_WIRE_USAGE),
    true,
  );
  assert.equal(openai.betas[0], null);
  assert.equal("thinking" in openai.payloads[0]!, false);
});

test("a refusal fallback prices each step on its actual model and tier", async () => {
  const { rows, payloads } = await runTurn(
    "refusal-fallback-pricing",
    "claude-sonnet-5",
    true,
    (_payload, index) =>
      index === 0
        ? anthropicReply("", ANTHROPIC_WIRE_USAGE, "refusal")
        : anthropicReply("recovered", ANTHROPIC_WIRE_USAGE),
    false,
    { resolveFallbackRuntime: () => ({ modelId: "claude-opus-5" }) },
  );
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0]?.model, "claude-sonnet-5");
  assert.equal("speed" in payloads[0]!, false);
  assert.equal(payloads[1]?.model, "claude-opus-5");
  assert.equal(payloads[1]?.speed, "fast");
  assert.deepEqual(
    rows.map((r) => [r.step, r.model]),
    [
      [0, "claude-sonnet-5"],
      [1, "claude-opus-5"],
    ],
  );
  assertUsd(rows[0]!.usage!.costUsd, 0.03);
  assertUsd(rows[1]!.usage!.costUsd, 0.15);
});

test("a refusal fallback records where each step was billed", async () => {
  const { rows } = await runTurn(
    "refusal-fallback-billing",
    "claude-sonnet-5",
    false,
    (_payload, index) =>
      index === 0
        ? anthropicReply("", ANTHROPIC_WIRE_USAGE, "refusal")
        : anthropicReply("recovered", ANTHROPIC_WIRE_USAGE),
    true,
    { resolveFallbackRuntime: () => ({ modelId: "claude-opus-5" }) },
  );
  assert.deepEqual(
    rows.map((r) => [r.model, r.transport?.billing, r.transport?.provider]),
    [
      ["claude-sonnet-5", "model_gateway", "anthropic"],
      ["claude-opus-5", "org_key", "anthropic"],
    ],
  );
});

for (const [baseId, cost] of [
  ["gpt-6-astra", 1.8],
  ["gpt-6.1-sol", 0.33],
  ["gpt-6.2-sol", 0.33],
  ["gpt-6.2-astra", 1.32],
] as const) {
  for (const gateway of [true, false]) {
    test(`${baseId} Ultrafast prices a successful turn exactly once through ${gateway ? "gateway" : "direct"}`, async () => {
      const { rows, payloads } = await runTurn(
        `${baseId}-ultrafast-${gateway}`,
        `${baseId}-ultrafast`,
        false,
        () => responsesReply("done", ASTRA_WIRE_USAGE, "ultrafast"),
        gateway,
      );
      assert.equal(payloads[0]?.model, gateway ? `openai/${baseId}` : baseId);
      assert.equal(payloads[0]?.service_tier, "ultrafast");
      assert.equal(rows.length, 1);
      assertUsd(rows[0]!.usage!.costUsd, cost);
      assert.equal(rows[0]!.model, `${baseId}-ultrafast`);
    });
  }
}

test("an Ultrafast turn OpenAI serves at another tier is priced at the base model's card for that tier", async () => {
  for (const [served, cost] of [
    [undefined, 1.8],
    ["fast", 0.6],
    ["priority", 0.6],
    ["default", 0.3],
    ["flex", 0.15],
  ] as const) {
    const { rows } = await runTurn(`astra-ultrafast-served-${served ?? "silent"}`, "gpt-6-astra-ultrafast", false, () =>
      responsesReply("done", ASTRA_WIRE_USAGE, served),
    );
    assertUsd(rows[0]!.usage!.costUsd, cost);
  }
});

test("a Claude turn is priced at the speed the provider served, whatever speed was requested", async () => {
  for (const [requested, served, cost] of [
    [true, "fast", 0.15],
    [true, "standard", 0.075],
    [true, undefined, 0.15],
    [false, "fast", 0.15],
    [false, "standard", 0.075],
  ] as const) {
    const { rows, payloads } = await runTurn(
      `opus-served-${requested}-${served ?? "silent"}`,
      "claude-opus-5",
      requested,
      () => anthropicReply("done", { ...ANTHROPIC_WIRE_USAGE, ...(served ? { speed: served } : {}) }),
    );
    assert.equal(payloads[0]!.speed, requested ? "fast" : undefined);
    assertUsd(rows[0]!.usage!.costUsd, cost);
  }
});

test("a stop_reason refusal retries on the admin-configured fallback runtime", async () => {
  const { payloads } = await runTurn(
    "refusal-configured-fallback",
    "claude-sonnet-5",
    false,
    (_payload, index) =>
      index === 0 ? anthropicReply("", ANTHROPIC_WIRE_USAGE, "refusal") : responsesReply("recovered", ASTRA_WIRE_USAGE),
    false,
    { resolveFallbackRuntime: () => ({ modelId: "gpt-6-sol", effortLevel: "low" }) },
  );
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1]?.model, "gpt-6-sol");
  assert.equal((payloads[1]?.reasoning as { effort?: string } | undefined)?.effort, "low");
});

test("an in-stream overload falls back to the configured runtime and stays retryable when that fails too", async () => {
  const models: unknown[] = [];
  const respond = (payload: Record<string, unknown>) => {
    models.push(payload.model);
    if (payload.model === "gpt-6-sol") return new Response("{}", { status: 400 });
    return sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]);
  };
  const fallback = { resolveFallbackRuntime: () => ({ modelId: "gpt-6-sol" }) };
  const turn = runTurn("overload-fallback", "claude-sonnet-5", false, respond, false, fallback);
  const error = await turn.catch((e: unknown) => e);
  assert.deepEqual(models, [...Array(4).fill("claude-sonnet-5"), "gpt-6-sol"]);
  assert.ok(error instanceof ProviderTurnError && error.retryable);
});

test("an unavailable gateway model fails the turn without fallback (no structured signal)", async () => {
  const outcome = await runTurn(
    "unavailable-configured-fallback",
    "claude-sonnet-5",
    false,
    () => responsesReply("recovered", ASTRA_WIRE_USAGE),
    false,
    {
      modelGateway: {
        url: "https://gateway.example/v1",
        apiKey: "k",
        apiKeyHeader: "x-k",
        models: {},
        reservedModelIds: new Set(["claude-sonnet-5"]),
      },
      resolveFallbackRuntime: () => ({ modelId: "gpt-6-sol", effortLevel: "low" }),
    },
  ).then(
    ({ payloads }) => payloads,
    () => [],
  );
  assert.deepEqual(outcome, []);
});

test("compaction retries a refused summary on the configured fallback model", async () => {
  const agent = createAgent({
    routes: createModelRoutes({
      apiKey: "sk-anthropic-test",
      openaiApiKey: "sk-openai-test",
      modelId: "claude-sonnet-5",
      resolveFallbackRuntime: () => ({ modelId: "gpt-6-sol" }),
    }),
  });
  const models: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    models.push(payload.model);
    return models.length === 1
      ? anthropicReply("", ANTHROPIC_WIRE_USAGE, "refusal")
      : responsesReply("summary of the work", ASTRA_WIRE_USAGE);
  }) as typeof globalThis.fetch;
  try {
    const text = await agent.compactHistory!({
      session: { id: "compact-fallback" } as AgentTurnInput["session"],
      history: [
        storedItem({ kind: "UserMessage", text: "hello" }, { sessionId: "compact-fallback", seq: 1, createdAt: 1 }),
        storedItem({ kind: "AgentMessage", text: "hi" }, { sessionId: "compact-fallback", seq: 2, createdAt: 2 }),
      ],
      recordModelCall: () => {},
    });
    assert.match(text, /summary of the work/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(models, ["claude-sonnet-5", "gpt-6-sol"]);
});
