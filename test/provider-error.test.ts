import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CapturedAssistantMessage, ProviderErrorInfo } from "../src/model/provider-capture.ts";
import { buildModelRuntime } from "../src/model/model-runtime.ts";
import { getRequiredModel } from "../src/model/pi-models.ts";
import { providerTurnError } from "../src/model/provider-error.ts";
import { completeChatRequest } from "../src/model/chat-completion.ts";
import { judgeFailureChain } from "../src/auto-pilot/merge-diagnostics.ts";
import { isNonRetryable } from "../src/core/turn-error.ts";

async function serve(t: test.TestContext, reply: (res: ServerResponse) => void): Promise<string> {
  const server = createServer((_req, res) => reply(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test("judge failures identify rejected schema parameters without echoing provider data", async (t) => {
  const error = {
    type: "invalid_request_error",
    code: "invalid_function_parameters",
    param: "tools[0].parameters",
    message: "private https://private.invalid",
  };
  const baseUrl = await serve(t, (res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  });
  const model = { ...getRequiredModel("gpt-5.5"), baseUrl } as Model<Api>;
  const route = {
    model,
    modelId: "private-route",
    source: "private",
    keys: { openai: "test-key" },
    billing: "org_key",
  } as const;
  const body = {
    messages: [{ role: "user", content: "private" }],
    response_format: { type: "json_schema", json_schema: { schema: { type: "object", properties: {} } } },
  };
  for (const known of [true, false]) {
    if (!known) Object.assign(error, { code: "private-code", param: "tools[0].parameters.private" });
    await assert.rejects(completeChatRequest(route, body, new AbortController().signal, "judge"), (failure) => {
      const diagnostic = judgeFailureChain(failure);
      assert.match(diagnostic, /HTTP 400.*bad_request/);
      assert.equal(diagnostic.includes("invalid_function_parameters"), known);
      assert.equal(diagnostic.includes("tools[0].parameters"), known);
      assert.equal(diagnostic.includes("additionalProperties"), known);
      assert.doesNotMatch(diagnostic, /private|https:|test-key/);
      return true;
    });
  }
});

async function failedCall(model: Model<Api>, provider: string): Promise<CapturedAssistantMessage> {
  const runtime = await buildModelRuntime({ [provider]: "test-key" });
  return runtime
    .streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { maxRetries: 0 })
    .result();
}

test("a LiteLLM 429 budget_exceeded keeps its status, type, code and body as providerError", async (t) => {
  const body = {
    error: {
      message: "Budget has been exceeded! Current cost: 5.1, Max budget: 5.0",
      type: "budget_exceeded",
      param: null,
      code: "400",
    },
  };
  const url = await serve(t, (res) => {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  const model = {
    id: "litellm-model",
    name: "litellm-model",
    api: "openai-completions",
    provider: "openai",
    baseUrl: url,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  } as Model<Api>;

  const failed = await failedCall(model, "openai");

  assert.equal(failed.stopReason, "error");
  assert.deepEqual(failed.providerError, { status: 429, type: "budget_exceeded", code: "400", body: body.error });
  assert.match(failed.errorMessage ?? "", /\(429\): /);
  const err = providerTurnError(failed);
  assert.deepEqual([err.code, err.status, err.retryable], ["model_budget", 429, false]);
});

const sse = (events: ({ type?: string } & Record<string, unknown>)[]) =>
  events.map((event) => `event: ${event.type ?? "chunk"}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const usage = { input_tokens: 1, output_tokens: 0, total_tokens: 1 };

test("an Anthropic error event mid-stream keeps its error type as providerError", async (t) => {
  const url = await serve(t, (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      sse([
        { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } },
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      ]),
    );
  });
  const model = { ...getRequiredModel("claude-opus-5"), baseUrl: url } as Model<Api>;

  const failed = await failedCall(model, "anthropic");

  assert.equal(failed.stopReason, "error");
  assert.deepEqual(failed.providerError, {
    type: "overloaded_error",
    body: { type: "overloaded_error", message: "Overloaded" },
  });
  const err = providerTurnError(failed);
  assert.deepEqual(
    [err.code, err.retryable, err.message],
    ["transient", true, "Model provider API error (overloaded_error): Overloaded"],
  );
});

test("providerTurnError maps documented status, type and code without reading errorMessage", () => {
  const failed = (providerError: ProviderErrorInfo | undefined, rawStopReason?: string) =>
    ({
      role: "assistant",
      stopReason: "error",
      errorMessage: "429 budget refusal timeout",
      providerError,
      rawStopReason,
    }) as CapturedAssistantMessage;
  for (const [message, code, retryable] of [
    [failed({ status: 429, type: "budget_exceeded" }), "model_budget", false],
    [failed({ status: 429, code: "insufficient_quota" }), "account", false],
    [failed({ status: 400, code: "context_length_exceeded" }), "context_too_long", false],
    [failed({ status: 401, type: "authentication_error" }), "auth", false],
    [failed({ status: 400, code: "cyber_policy" }), "refusal", false],
    [failed({ status: 402, type: "billing_error", code: "insufficient_credits" }), "account", false],
    [failed({ status: 429, type: "rate_limit_error" }), "rate_limit", true],
    [failed({ status: 404, type: "not_found_error" }), "not_found", false],
    [failed({ status: 404, code: "model_not_found" }), "not_found", false],
    [failed({ status: 400, type: "invalid_request_error" }), "bad_request", false],
    [failed({ status: 422 }), "bad_request", false],
    [failed({ status: 529, type: "overloaded_error" }), "transient", true],
    [failed({ status: 503, type: "invalid_request_error" }), "transient", true],
    [failed(undefined, "refusal"), "refusal", false],
    [failed(undefined, "content_filter"), "refusal", false],
    [failed(undefined), "unknown", true],
  ] as const) {
    const error = providerTurnError(message);
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal(error.raw, "429 budget refusal timeout");
  }
});

function failedWith(providerError: ProviderErrorInfo | undefined): CapturedAssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: "irrelevant text",
    timestamp: 0,
    ...(providerError ? { providerError } : {}),
  } as CapturedAssistantMessage;
}

test("gateway model_unavailable is its own code so the turn falls back", () => {
  assert.equal(providerTurnError(failedWith({ status: 404, type: "model_unavailable" })).code, "model_unavailable");
});

test("over-window prompts classify as context_too_long from structured signals", () => {
  assert.equal(providerTurnError(failedWith({ status: 413, type: "request_too_large" })).code, "context_too_long");
  const anthropic400 = failedWith({ status: 400, type: "invalid_request_error" });
  assert.equal(
    providerTurnError(anthropic400, { contextWindow: 200_000, lastInputTokens: 195_000 }).code,
    "context_too_long",
  );
  assert.equal(
    providerTurnError(anthropic400, { contextWindow: 200_000, lastInputTokens: 20_000 }).code,
    "bad_request",
  );
});

test("Anthropic 400 invalid_request_error credit-balance and spend-limit bodies classify as account", () => {
  const body = (message: string) => ({ error: { type: "invalid_request_error", message } });
  const mk = (message: string, status = 400) =>
    failedWith({ status, type: "invalid_request_error", body: body(message) });
  for (const msg of [
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "You have reached your specified API usage limits.",
    "You have reached your specified workspace API usage limits.",
  ]) {
    const err = providerTurnError(mk(msg), { contextWindow: 200_000, lastInputTokens: 195_000 });
    assert.deepEqual([err.code, err.retryable, err.status], ["account", false, 400]);
  }
  const sse = { ...failedWith(undefined), errorMessage: JSON.stringify(body("Your credit balance is too low.")) };
  assert.deepEqual([providerTurnError(sse).code, providerTurnError(sse).retryable], ["account", false]);
  assert.equal(providerTurnError(mk("tools.0.input_schema.properties.billing: invalid")).code, "bad_request");
  const rawOnly = {
    ...failedWith({ status: 400, type: "invalid_request_error" }),
    errorMessage: "Your credit balance is too low.",
  };
  assert.equal(providerTurnError(rawOnly).code, "bad_request");
  assert.equal(providerTurnError(mk("Your credit balance is too low.", 503)).code, "transient");
});

const served: Record<string, { provider: string; body: (reason: string) => string }> = {
  "anthropic-messages": {
    provider: "anthropic",
    body: (reason) =>
      sse([
        { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } },
        { type: "message_delta", delta: { stop_reason: reason }, usage },
        { type: "message_stop" },
      ]),
  },
  "openai-responses": {
    provider: "openai",
    body: (reason) =>
      sse([
        {
          type: "response.incomplete",
          response: { id: "r", status: "incomplete", incomplete_details: { reason }, output: [], usage },
        },
      ]),
  },
  "openai-completions": {
    provider: "openrouter",
    body: (reason) =>
      sse([{ id: "c", choices: [{ index: 0, delta: {}, finish_reason: reason }] }]) + "data: [DONE]\n\n",
  },
};

test("a stop the provider made on purpose is not retried; every other error stop is", async (t) => {
  for (const [api, reason, rawStopReason, code, retried] of [
    ["anthropic-messages", "refusal", "refusal", "refusal", false],
    ["anthropic-messages", "sensitive", "sensitive", "unknown", false],
    ["anthropic-messages", "new_reason", "new_reason", "unknown", true],
    ["openai-responses", "content_filter", "incomplete.content_filter", "unknown", false],
    ["openai-responses", "new_reason", "incomplete.new_reason", "unknown", true],
    ["openai-completions", "content_filter", "content_filter", "refusal", false],
    ["openai-completions", "network_error", "network_error", "unknown", true],
    ["openai-completions", "new_reason", "new_reason", "unknown", true],
    ..."guardrail_intervened content_filtered SAFETY RECITATION BLOCKLIST PROHIBITED_CONTENT SPII IMAGE_SAFETY IMAGE_PROHIBITED_CONTENT IMAGE_RECITATION ESCALATION PUP_LIMITED_DISABLED MODEL_ARMOR"
      .split(" ")
      .map((raw) => [undefined, raw, raw, "unknown", false] as const),
    ...["malformed_model_output", "malformed_tool_use", "OTHER", "MALFORMED_FUNCTION_CALL", "LANGUAGE"].map(
      (raw) => [undefined, raw, raw, "unknown", true] as const,
    ),
  ] as const) {
    let failed = { role: "assistant", stopReason: "error", rawStopReason } as CapturedAssistantMessage;
    if (api) {
      const url = await serve(t, (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(served[api]!.body(reason));
      });
      const model = {
        ...getRequiredModel("claude-opus-5"),
        id: api,
        api,
        provider: served[api]!.provider,
        baseUrl: url,
      };
      failed = await failedCall(model as Model<Api>, served[api]!.provider);
      assert.deepEqual([failed.stopReason, failed.rawStopReason], ["error", rawStopReason], `${api} ${reason}`);
    }
    const err = providerTurnError(failed);
    assert.deepEqual([err.code, isNonRetryable(err)], [code, !retried], `${api} ${reason}`);
  }
});
