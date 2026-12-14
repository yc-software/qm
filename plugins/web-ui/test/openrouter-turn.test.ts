import { applyRuntimeOptions } from "./runtime-fixture.ts";
import { metadata } from "./model-metadata.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { Context } from "@earendil-works/pi-ai";
import { makeCoreStreamFn } from "../src/core-bridge.ts";
import { getModelOptions } from "../src/model-options.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a web turn submits the fetched OpenRouter model selected by runtime config", async () => {
  await applyRuntimeOptions(
    null,
    ["anthropic/claude-sonnet-4.5"],
    { modelId: "anthropic/claude-sonnet-4.5" },
    {
      "anthropic/claude-sonnet-4.5": metadata(
        "anthropic/claude-sonnet-4.5",
        "Anthropic: Claude Sonnet 4.5",
        "openrouter",
      ),
    },
  );
  const model = getModelOptions()[0]!.model;
  const submitted: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input, init) => {
    submitted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ status: "ok", reply: "ready" });
  }) as typeof fetch;
  const agent = {
    state: { model, messages: [{ role: "user", content: "hello", timestamp: 0 }], tools: [] },
  } as unknown as Agent;
  let fastMode = true;
  const turn = makeCoreStreamFn("web:alice:new", agent, () => ({ effortLevel: "high", fastMode }));
  const stream = await turn(model, {} as Context);
  fastMode = false;
  await stream.result();
  assert.equal(submitted[0]?.model, "anthropic/claude-sonnet-4.5");
  assert.equal(submitted[0]?.fastMode, true, "the turn carries the options chosen when it was sent");
});
