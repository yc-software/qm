import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getRequiredModel, modelSupportsFastMode } from "../src/model/pi-models.ts";
import { buildModelRuntime, probeModel } from "../src/model/model-runtime.ts";
import { recordRequests } from "./support/gateway-stream.ts";

const bindingBeta = "thinking-binding-controls-2026-08-01";
const ADAPTIVE_BOUND = {
  type: "adaptive",
  display: "summarized",
  block_binding: { prefix_mismatch_behavior: "drop_block" },
};
const context = { messages: [{ role: "user" as const, content: "Reply OK.", timestamp: 0 }] };

for (const modelId of ["claude-opus-5-5", "claude-sonnet-5-5"])
  test(`${modelId} wire requests keep mandatory thinking, caller hooks and beta headers across Pi entry points`, (t) =>
    assertMandatoryThinkingWire(t, modelId));

test("claude-haiku-5-5 wire requests bind adaptive thinking at every effort and turn thinking off only without one", async (t) => {
  const requests = recordRequests(t, "OK");
  const model = getRequiredModel("claude-haiku-5-5", false);
  const runtime = await buildModelRuntime({ anthropic: "sk-offline-test-key" });
  for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
    const response = await runtime.streamSimple(model, context, { reasoning: effort, maxRetries: 0 }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
    const request = last(requests);
    assert.ok(request.headers.get("anthropic-beta")?.includes(bindingBeta));
    assert.deepEqual(request.body.thinking, ADAPTIVE_BOUND);
    assert.deepEqual(request.body.output_config, { effort });
    assert.equal(request.body.temperature, undefined);
  }
  await probeModel(model, { anthropic: "sk-offline-test-key" }, AbortSignal.timeout(10_000), false);
  const probe = last(requests);
  assert.deepEqual(probe.body.thinking, { type: "disabled" });
  assert.equal(probe.body.output_config, undefined);
  assert.equal(probe.body.speed, undefined);
  assert.ok(!probe.headers.get("anthropic-beta")?.includes("fast-mode-2026-02-01"));
});

function last(requests: ReturnType<typeof recordRequests>): { headers: Headers; body: Record<string, unknown> } {
  const request = requests.at(-1)!;
  return { headers: request.headers, body: JSON.parse(request.body) };
}

async function assertMandatoryThinkingWire(t: TestContext, modelId: string): Promise<void> {
  const requests = recordRequests(t, "OK");
  const model = { ...getRequiredModel(modelId, false), headers: { "anthropic-beta": "prior-beta" } };
  const runtime = await buildModelRuntime({ anthropic: "sk-offline-test-key" });
  for (const effort of [undefined, "low", "xhigh", "max"] as const) {
    const response = await runtime
      .streamSimple(model, context, {
        reasoning: effort,
        maxRetries: 0,
        onPayload: (payload) => ({ ...(payload as object), metadata: { user_id: "caller-hook" } }),
      })
      .result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
    const request = last(requests);
    assert.ok(request.headers.get("anthropic-beta")?.includes("prior-beta"));
    assert.ok(request.headers.get("anthropic-beta")?.includes(bindingBeta));
    assert.deepEqual(request.body.thinking, ADAPTIVE_BOUND);
    assert.deepEqual(request.body.metadata, { user_id: "caller-hook" });
    if (effort) assert.deepEqual(request.body.output_config, { effort });
  }
  const streamed = await runtime.stream(model, context, { maxRetries: 0 }).result();
  assert.equal(streamed.stopReason, "stop", streamed.errorMessage);
  assert.deepEqual(last(requests).body.thinking, ADAPTIVE_BOUND);
  const fast = modelSupportsFastMode(modelId);
  await probeModel(model, { anthropic: "sk-offline-test-key" }, AbortSignal.timeout(10_000), fast);
  assert.equal(last(requests).body.speed, fast ? "fast" : undefined);
  const betas = last(requests).headers.get("anthropic-beta")!.split(",");
  assert.equal(betas.filter((beta) => beta === bindingBeta).length, 1);
  assert.equal(betas.includes("fast-mode-2026-02-01"), fast);
  assert.deepEqual(model.headers, { "anthropic-beta": "prior-beta" });

  const gateway = await buildModelRuntime(
    {},
    {
      url: "https://gateway.invalid",
      apiKey: "test-gateway-key",
      apiKeyHeader: "x-test-key",
      models: { [model.id]: "routed-opus" },
    },
  );
  await gateway.streamSimple(model, context, { reasoning: "low", maxRetries: 0 }).result();
  const routed = last(requests);
  assert.equal(routed.body.model, "routed-opus");
  assert.equal(routed.headers.get("x-test-key"), "test-gateway-key");
  assert.ok(!routed.headers.get("anthropic-beta")?.includes(bindingBeta));
  assert.deepEqual(routed.body.thinking, { type: "adaptive", display: "summarized" });

  await runtime
    .streamSimple(getRequiredModel("claude-haiku-4-5", false), context, { reasoning: "low", maxRetries: 0 })
    .result();
  const haiku = last(requests);
  assert.ok(!haiku.headers.get("anthropic-beta")?.includes(bindingBeta));
  assert.ok(haiku.headers.get("anthropic-beta")?.includes("interleaved-thinking"));
}
