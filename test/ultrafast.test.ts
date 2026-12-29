import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateCost } from "@earendil-works/pi-ai";
import { zstdDecompressSync } from "node:zlib";
import { getRequiredModel, modelSupported, resolveModel } from "../src/model/pi-models.ts";
import { resolveIndividualAuthRouting } from "../src/core/individual-auth-routing.ts";
import { zeroUsage, buildModelRuntime, piUsageToCallUsage, wantsFastMode } from "../src/model/model-runtime.ts";

for (const [baseId, shortCost, longCost] of [
  ["gpt-6-astra", 0.3, 6.35],
  ["gpt-6.1-sol", 0.055, 1.26],
  ["gpt-6.2-sol", 0.055, 1.26],
  ["gpt-6.2-astra", 0.22, 5.04],
] as const) {
  const id = `${baseId}-ultrafast`;

  test(`${baseId} Ultrafast is an explicit API-only Pi choice with its own full pricing card`, () => {
    const model = getRequiredModel(id);
    assert.equal(model.provider, "openai");
    assert.equal(model.api, "openai-responses");
    assert.equal(wantsFastMode(true, id), false);
    assert.equal(modelSupported(id), true);
    assert.equal(resolveModel(`codex/${id}`), undefined);
    for (const tokens of [
      { input: 10_000, output: 2_000, cacheRead: 50_000, cacheWrite: 4_000 },
      { input: 300_000, output: 2_000, cacheRead: 50_000, cacheWrite: 4_000 },
    ]) {
      const standardUsage = { ...zeroUsage(), ...tokens };
      const ultrafastUsage = { ...zeroUsage(), ...tokens };
      calculateCost(getRequiredModel(baseId), standardUsage);
      calculateCost(model, ultrafastUsage);
      const standard = piUsageToCallUsage(standardUsage, getRequiredModel(baseId), false, undefined)!;
      const ultrafast = piUsageToCallUsage(ultrafastUsage, model, false, undefined)!;
      assert.ok(Math.abs(standard.costUsd - (tokens.input === 10_000 ? shortCost : longCost)) < 1e-9);
      assert.ok(Math.abs(ultrafast.costUsd - standard.costUsd * 6) < 1e-9);
    }
    const oauth = { kind: "oauth", oauth: { accessToken: "test" } } as never;
    assert.equal(resolveIndividualAuthRouting(null, oauth, id), null);
    const apiKey = { kind: "apikey", apiKey: "test" } as never;
    assert.equal(resolveIndividualAuthRouting(null, apiKey, id)?.model, id);
    assert.equal(resolveIndividualAuthRouting(apiKey, null, id), null);
  });

  for (const gateway of [false, true]) {
    test(`${baseId} Ultrafast reaches the wire across every runtime call path (${gateway ? "gateway" : "direct"})`, async (t) => {
      const config = gateway
        ? {
            url: "https://gateway.example.test/v1",
            apiKey: "gateway-key",
            apiKeyHeader: "api-key",
            models: { [id]: `router/${baseId}` },
          }
        : undefined;
      const runtime = await buildModelRuntime({ openai: "test-key" }, config);
      const originalFetch = globalThis.fetch;
      t.after(() => {
        globalThis.fetch = originalFetch;
      });
      for (const method of ["stream", "streamSimple", "complete", "completeSimple"] as const) {
        let request: { url: string; body: Record<string, unknown>; headers: Headers } | undefined;
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          const text =
            headers.get("content-encoding") === "zstd"
              ? zstdDecompressSync(init?.body as Uint8Array).toString()
              : String(init?.body);
          request = { url: String(url), body: JSON.parse(text), headers };
          return new Response(JSON.stringify({ error: { message: "offline test" } }), { status: 400 });
        }) as typeof fetch;
        const result = runtime[method](
          getRequiredModel(id),
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          {
            transport: "sse",
            maxRetries: 0,
            onPayload: (payload) => ({
              ...(payload as object),
              service_tier: "priority",
              metadata: { preserved: "yes" },
            }),
          },
        );
        const response = "result" in result ? await result.result() : await result;
        assert.ok(request, `${method}: ${response.errorMessage}`);
        assert.equal(request.body.model, gateway ? `router/${baseId}` : baseId);
        assert.equal(request.body.service_tier, "ultrafast");
        assert.deepEqual(request.body.metadata, { preserved: "yes" });
        assert.equal(response.model, id);
        if (gateway) assert.equal(request.headers.get("api-key"), "gateway-key");
      }
    });
  }
}

test("an Ultrafast request served on another tier is charged what Pi charges the base model on that tier", async (t) => {
  const runtime = await buildModelRuntime({ openai: "test-key" });
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  const tokens = { input_tokens: 12_000, output_tokens: 3_000, total_tokens: 15_000 };
  for (const servedTier of ["flex", "priority", "default"]) {
    globalThis.fetch = (async () => {
      const response = { id: "resp_1", status: "completed", service_tier: servedTier, output: [], usage: tokens };
      const body = [
        { type: "response.created", response: { ...response, status: "in_progress" } },
        { type: "response.completed", response },
      ]
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const stream = (id: string) =>
      runtime
        .stream(
          getRequiredModel(id),
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          { transport: "sse", maxRetries: 0 },
        )
        .result();
    const base = await stream("gpt-6-astra");
    const ultrafast = await stream("gpt-6-astra-ultrafast");
    const charged = piUsageToCallUsage(ultrafast.usage, getRequiredModel("gpt-6-astra-ultrafast"), false, servedTier)!;
    assert.ok(base.usage.cost.total > 0);
    assert.ok(Math.abs(charged.costUsd - base.usage.cost.total) < 1e-9, `${servedTier}: ${charged.costUsd}`);
  }
});

const sse = (...events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const refusal = { message: "Invalid service_tier argument", type: "invalid_request_error", param: "service_tier" };

for (const [shape, refuse] of [
  ["a 400", () => new Response(JSON.stringify({ error: refusal }), { status: 400 })],
  ["a streamed error event", () => sse({ type: "response.created", response: {} }, { type: "error", error: refusal })],
] as const)
  test(`an own key whose project refuses the requested tier with ${shape} is answered on the default tier`, async (t) => {
    const runtime = await buildModelRuntime({ openai: "test-key" });
    const originalFetch = globalThis.fetch;
    t.after(() => (globalThis.fetch = originalFetch));
    const tiers: unknown[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      tiers.push(body.service_tier);
      if (body.service_tier) return refuse();
      return sse({ type: "response.completed", response: { status: "completed", output: [], usage: {} } });
    }) as typeof fetch;
    for (const id of ["gpt-6-astra-ultrafast", "gpt-6-astra"]) {
      const reply = await runtime
        .stream(
          getRequiredModel(id),
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
          {
            transport: "sse",
            maxRetries: 0,
            onPayload: (payload) => ({ ...(payload as object), service_tier: "priority" }),
          },
        )
        .result();
      assert.equal(reply.stopReason, "stop", reply.errorMessage);
    }
    assert.deepEqual(tiers, ["ultrafast", undefined, undefined]);
  });
