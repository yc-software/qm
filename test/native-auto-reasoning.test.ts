import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgent } from "../src/agent/agent-run.ts";
import { applyReasoningMode } from "../src/agent/turn-effort.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import {
  getRequiredModel,
  thinkingLevelsFor,
  safeModelMetadata,
  supportedEffortLevel,
} from "../src/model/pi-models.ts";
import { validateRuntimeChoice } from "../src/api/runtime-config.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { setGatewayModels } from "../src/model/gateway-models.ts";
import { testConfigStore } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const adaptiveId = "claude-sonnet-4-6";

test("native Auto is model specific, while legacy auto remains valid", () => {
  assert.equal(validateRuntimeChoice({ modelId: adaptiveId, effortLevel: "auto" }), null);
  assert.equal(validateRuntimeChoice({ modelId: adaptiveId, effortLevel: "adaptive" }), null);
  for (const modelId of ["gpt-6-astra", "codex/gpt-5.4", "claude-haiku-4-5", "openrouter/auto"])
    assert.equal(validateRuntimeChoice({ modelId, effortLevel: "adaptive" }), "effort_not_supported");
  assert.deepEqual(
    safeModelMetadata(adaptiveId)?.efforts.map(({ value }) => value),
    thinkingLevelsFor(adaptiveId),
  );
});

test("gateway capability is determined by the real API and metadata, not its model name", (t) => {
  t.after(() => setGatewayModels([]));
  const model = getRequiredModel(adaptiveId);
  setGatewayModels([
    { ...model, provider: "qm:gateway", id: "gateway/opaque", api: "anthropic-messages" },
    { ...model, provider: "qm:gateway", id: "gateway/claude-sonnet-4-6", api: "openai-completions", compat: {} },
  ]);
  assert.ok(thinkingLevelsFor("gateway/opaque").includes("adaptive"));
  assert.ok(!thinkingLevelsFor("gateway/claude-sonnet-4-6").includes("adaptive"));
});

test("effort levels follow each model's catalog, and unsupported levels fall back to the nearest one", (t) => {
  t.after(() => setGatewayModels([]));
  const thinkingLevelMap = { minimal: null, xhigh: null, max: null };
  setGatewayModels([
    { ...getRequiredModel("openrouter/auto"), provider: "qm:gateway", id: "gateway/three", thinkingLevelMap },
  ]);
  const graded = ["low", "medium", "high"];
  assert.deepEqual(thinkingLevelsFor(adaptiveId), ["auto", "adaptive", "default", ...graded, "max", "ultracode"]);
  assert.deepEqual(thinkingLevelsFor("claude-haiku-4-5"), ["auto", "default", ...graded]);
  assert.deepEqual(thinkingLevelsFor("gateway/three"), ["auto", ...graded]);
  assert.deepEqual(thinkingLevelsFor("gpt-4o"), ["auto", "default"]);
  assert.equal(supportedEffortLevel(adaptiveId, "xhigh"), "max");
  assert.equal(supportedEffortLevel("gateway/three", "ultracode"), "high");
  assert.equal(supportedEffortLevel("gpt-4o", "high"), undefined);
  const three = safeModelMetadata("gateway/three");
  assert.deepEqual(
    three?.efforts.map(({ label }) => label),
    ["Default", "Low", "Medium", "High"],
  );
  assert.deepEqual(
    ["adaptive", "medium", "xhigh", "ultracode"].map((level) => three?.nearestEffort[level]),
    ["auto", "medium", "high", "high"],
  );
  assert.equal(safeModelMetadata("claude-haiku-4-5")?.nearestEffort.adaptive, "auto");
});

test("mode serialization retains unrelated output configuration and rejects unsupported Auto", () => {
  const payload = {
    thinking: { type: "enabled", budget_tokens: 1000 },
    output_config: { effort: "high", format: "json" },
  };
  assert.deepEqual(applyReasoningMode(payload, getRequiredModel(adaptiveId), "adaptive"), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { format: "json" },
  });
  assert.throws(() => applyReasoningMode({}, getRequiredModel("gpt-5.4"), "adaptive"), /not supported/);
});

test("real Pi AgentSession and Anthropic serializer send Auto without a fixed effort across credential routes", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const requests: Array<{ headers: Headers; body: Record<string, any> }> = [];
  let sendTool = false;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const events: Array<Record<string, unknown>> = [
      {
        type: "message_start",
        message: {
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: adaptiveId,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    if (sendTool) {
      sendTool = false;
      events.splice(
        1,
        4,
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Use the attachment tool." },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "test-preserved-signature" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "attach-native-auto", name: "attach", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: JSON.stringify({ files: ["test.txt"] }) },
        },
        { type: "content_block_stop", index: 1 },
      );
      events[events.length - 2] = {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 10 },
      };
    }
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  for (const modelId of [adaptiveId, "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"])
    for (const route of ["api-key", "personal-key", "oauth", "gateway"] as const) {
      await t.test(`${modelId}/${route}`, async () => {
        const agent = createAgent({
          routes: createModelRoutes({
            defaultModelId: modelId,
            ...(route === "gateway"
              ? {
                  modelGateway: {
                    url: "https://gateway.invalid",
                    apiKey: "test-key",
                    apiKeyHeader: "x-gateway-key",
                    models: { [modelId]: "routed-model" },
                  },
                }
              : { apiKey: "sk-offline-test-key" }),
          }),
        });
        t.after(() => agent.close?.());
        const mandatoryThinking = getRequiredModel(modelId).thinkingLevelMap?.off === null;
        for (const effortLevel of [
          "high",
          "adaptive",
          "default",
          "auto",
          "adaptive",
          "low",
          ...(mandatoryThinking ? ["xhigh", "max", "ultracode", "medium"] : []),
        ]) {
          sendTool = true;
          const result = await agent.runTurn({
            session: { id: `native-auto-${modelId}-${route}` } as AgentTurnInput["session"],
            input: "Reply OK",
            systemPrompt: "Reply OK",
            history: [],
            tools: { attach: async () => ({ ok: true, files: [], staged: 0 }) } as unknown as AgentTurnInput["tools"],
            scopeLabel: personalScope("test"),
            orgScopeId: "org:test",
            runtime: { effortLevel },
            ...(route === "personal-key" || route === "oauth"
              ? { providerKeys: { anthropic: route === "oauth" ? "sk-ant-oat-offline-test" : "sk-personal-test" } }
              : {}),
            emit: async (entry) => ({ ...entry, seq: 1, createdAt: Date.now() }) as never,
            recordModelCall: () => {},
            cancel: AbortSignal.timeout(10_000),
          });
          assert.equal(result.reply, "OK");
          const request = requests.at(-1)!;
          const assistant = request.body.messages.find((message: { role: string }) => message.role === "assistant");
          assert.deepEqual(
            assistant.content.find((block: { type: string }) => block.type === "thinking"),
            { type: "thinking", thinking: "Use the attachment tool.", signature: "test-preserved-signature" },
          );
          assert.equal(request.body.temperature, undefined);
          assert.equal(request.body.thinking?.budget_tokens, undefined);
          assert.equal(request.body.max_tokens, getRequiredModel(modelId).maxTokens);
          if (effortLevel === "adaptive" || effortLevel === "default")
            assert.equal(request.body.output_config?.effort, undefined);
          else
            assert.equal(
              request.body.output_config?.effort,
              { auto: "low", ultracode: "max" }[effortLevel] ?? effortLevel,
            );
          if (effortLevel === "default" && !mandatoryThinking) assert.equal(request.body.thinking, undefined);
          else assert.equal(request.body.thinking?.type, "adaptive");
          if (route === "gateway") {
            assert.equal(request.body.model, "routed-model");
            assert.equal(request.headers.get("x-gateway-key"), "test-key");
          }
          if (route === "oauth") assert.match(request.headers.get("authorization") ?? "", /^Bearer /);
          if (route === "personal-key") assert.equal(request.headers.get("x-api-key"), "sk-personal-test");
        }
      });
    }
});

test("runtime scope writes and turn dispatch reject unsupported modes without changing legacy selections", async () => {
  const { resolveRuntimeChoice } = await import("../src/agent/runtime-choice.ts");
  const { createRuntimeService } = await import("../src/agent/runtime-control.ts");
  const config = testConfigStore("default-org");
  const active = { modelId: "claude-sonnet-5", effortLevel: "auto" };
  await config.setRuntimeSelection(personalScope("test"), active);
  const service = createRuntimeService({ config }, { authorizesCapabilityScope: async () => true });
  const claims = {
    actorId: "test",
    scopeId: personalScope("test"),
    internalAudience: true,
    personAuthority: true,
    exp: Date.now() + 60_000,
  };
  for (const effort of ["adaptive", "default"]) {
    const result = await service(claims, active, { action: "set", effort, lifetime: "scope" });
    assert.equal(result.ok, true);
    assert.equal(
      (await resolveRuntimeChoice(config, "org:default-org", personalScope("test"), active)).effortLevel,
      effort,
    );
  }
  assert.deepEqual(
    await service(claims, active, { action: "set", effort: "adaptive", model: "gpt-6-astra", lifetime: "scope" }),
    { ok: false, error: "effort_not_supported" },
  );
  assert.equal(config.getRuntimeSelection(personalScope("test"))?.effortLevel, "default");
  await assert.rejects(
    async () =>
      await resolveRuntimeChoice(config, "org:default-org", personalScope("test"), active, {
        modelId: "gpt-6-astra",
        effortLevel: "adaptive",
      }),
    /not supported/,
  );
  await config.setRuntimeSelection(personalScope("test"), active);
  assert.equal(
    (await resolveRuntimeChoice(config, "org:default-org", personalScope("test"), active)).effortLevel,
    "auto",
  );
});
