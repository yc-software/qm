import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Type } from "typebox";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { resolveModel } from "../src/model/pi-models.ts";
import { setCustomProviders } from "../src/model/custom-providers.ts";
import { buildModelRuntime } from "../src/model/model-runtime.ts";
import { configurePublicFetch } from "../src/util/network.ts";
import { verificationUpstream } from "./support/model-verification-upstream.ts";

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const DROP_BLOCK = { prefix_mismatch_behavior: "drop_block" };

afterEach(() => {
  setCustomProviders([]);
  configurePublicFetch(new Set());
});

function register(baseUrl: string, models: Array<{ id: string; reasoning?: boolean }>, protocol = "anthropic"): void {
  configurePublicFetch(new Set([new URL(baseUrl).origin]), () => false);
  setCustomProviders([
    { id: "direct", name: "Direct", protocol: protocol as "anthropic", baseUrl, models: models.map((m) => ({ ...m })) },
  ]);
}

function replayContext(model: Model<Api>, firstPrompt: string): Context {
  const prior: AssistantMessage = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "working it out", thinkingSignature: "signed-block" },
      { type: "text", text: "391" },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  return {
    systemPrompt: "terse",
    tools: [{ name: "lookup", description: "Look something up.", parameters: Type.Object({}) }],
    messages: [
      { role: "user", content: firstPrompt, timestamp: Date.now() },
      prior,
      { role: "user", content: "add 9", timestamp: Date.now() },
    ],
  };
}

async function send(model: Model<Api>, reasoning?: "high"): Promise<void> {
  const runtime = await buildModelRuntime({ direct: "sk-direct" }, undefined, "turn", "long");
  const reply = await runtime
    .streamSimple(model, replayContext(model, "rewritten context: what is 17*23?"), reasoning ? { reasoning } : {})
    .result();
  assert.equal(reply.stopReason, "stop", reply.errorMessage);
}

test("a custom anthropic model of a known adaptive model sends thinking binding even with reasoning off and caches only system and tools for an hour", async () => {
  const upstream = await verificationUpstream();
  try {
    register(upstream.url, [{ id: "claude-opus-5-5" }]);
    const model = resolveModel("custom/direct/claude-opus-5-5") as Model<Api>;
    await send(model);
    const [call] = upstream.requests;
    assert.ok(call);
    assert.equal(call.body.model, "claude-opus-5-5");
    assert.ok(String(call.beta).split(",").includes(BINDING_BETA));
    assert.deepEqual(call.body.thinking, { type: "adaptive", display: "summarized", block_binding: DROP_BLOCK });
    const replayed = (call.body.messages as Array<{ content: unknown }>)[1]!.content as Array<{ type: string }>;
    assert.equal(replayed[0]!.type, "thinking");
    const breakpoint = (blocks: unknown) => (blocks as Array<{ cache_control?: object }>).at(-1)!.cache_control;
    const hour = { type: "ephemeral", ttl: "1h" };
    assert.deepEqual(breakpoint(call.body.system), hour);
    assert.deepEqual(breakpoint(call.body.tools), hour);
    assert.deepEqual(breakpoint((call.body.messages as Array<{ content: unknown }>).at(-1)!.content), {
      type: "ephemeral",
    });
  } finally {
    await upstream.close();
  }
});

test("reasoning on a custom anthropic model of a known adaptive model uses adaptive thinking with binding", async () => {
  const upstream = await verificationUpstream();
  try {
    register(upstream.url, [{ id: "claude-opus-5-5", reasoning: true }]);
    await send(resolveModel("custom/direct/claude-opus-5-5") as Model<Api>, "high");
    const thinking = upstream.requests[0]!.body.thinking as Record<string, unknown>;
    assert.equal(thinking.type, "adaptive");
    assert.deepEqual(thinking.block_binding, DROP_BLOCK);
    assert.equal(thinking.budget_tokens, undefined);
  } finally {
    await upstream.close();
  }
});

test("a custom anthropic model with an unrecognized id keeps the plain request", async () => {
  const upstream = await verificationUpstream();
  try {
    register(upstream.url, [{ id: "compat-large" }]);
    await send(resolveModel("custom/direct/compat-large") as Model<Api>);
    const [call] = upstream.requests;
    assert.equal(call!.beta?.includes(BINDING_BETA) ?? false, false);
    assert.equal(call!.body.thinking, undefined);
  } finally {
    await upstream.close();
  }
});

test("only anthropic-protocol custom models take on a known model's thinking traits", () => {
  register("https://llm.example.test/v1", [{ id: "claude-opus-5-5" }], "openai");
  const model = resolveModel("custom/direct/claude-opus-5-5");
  assert.equal(model?.api, "openai-completions");
  assert.equal(model?.compat, undefined);
  assert.equal(model?.thinkingLevelMap, undefined);
});

test("a custom model whose provider is gone fails as unavailable instead of sending its id upstream", async () => {
  const upstream = await verificationUpstream();
  try {
    register(upstream.url, [{ id: "claude-opus-5-5" }]);
    const model = resolveModel("custom/direct/claude-opus-5-5") as Model<Api>;
    const runtime = await buildModelRuntime({ direct: "sk-direct" });
    setCustomProviders([]);
    const reply = await runtime.streamSimple(model, replayContext(model, "hi"), {}).result();
    assert.equal(reply.stopReason, "error");
    assert.match(String(reply.errorMessage), /Model is unavailable: custom\/direct\/claude-opus-5-5/);
    assert.equal((reply as { providerError?: { type?: string } }).providerError?.type, "model_unavailable");
    assert.equal(upstream.requests.length, 0);
  } finally {
    await upstream.close();
  }
});
