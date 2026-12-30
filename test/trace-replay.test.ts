import { test } from "node:test";
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { createWorld } from "../scripts/trace-replay/world.ts";
import { replayTurn } from "../scripts/trace-replay/run.ts";

test("a replayed turn gets recorded output for a repeated call and a simulated one for a new call", async (t) => {
  const faux = registerFauxProvider();
  t.after(() => faux.unregister());
  const tools = [{ name: "lookup", description: "Look up a company", input_schema: { type: "object" } }];
  const worldOptions = {
    tools,
    recorded: [{ tool: "lookup", args: { name: "Acme" }, output: '{"name":"Acme","batch":"X1"}', isError: false }],
    simulator: faux.getModel(),
    apiKey: "unused",
    agentSystemPrompt: "You help with companies.",
    date: "today",
  };
  const world = createWorld(worldOptions);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("lookup", { name: "Acme" }), fauxToolCall("lookup", { name: "Beta" })]),
    fauxAssistantMessage(fauxText('{"name":"Beta","batch":"X2"}')),
    fauxAssistantMessage([fauxToolCall("missing", {})]),
    fauxAssistantMessage(fauxText("Acme is in X1 and Beta in X2.")),
  ]);
  const run = await replayTurn({
    model: faux.getModel(),
    apiKey: "unused",
    system: "You help with companies.",
    tools,
    startMessages: [{ role: "user", content: "Which batches are Acme and Beta in?", timestamp: 0 }],
    world,
    maxSteps: 5,
  });
  assert.deepEqual(
    run.steps.flatMap((step) => step.calls.map((call) => [call.tool, call.source, call.output])),
    [
      ["lookup", "recorded", '{"name":"Acme","batch":"X1"}'],
      ["lookup", "simulated", '{"name":"Beta","batch":"X2"}'],
      ["missing", "unknown-tool", "Unknown tool: missing"],
    ],
  );
  assert.equal(run.stoppedBecause, "replied");
  assert.equal(run.reply, "Acme is in X1 and Beta in X2.");

  const calls = faux.state.callCount;
  const reused = createWorld({ ...worldOptions, simulatedBefore: world.simulatedCalls() });
  assert.deepEqual(await reused.answer("lookup", { name: "Beta" }), {
    output: '{"name":"Beta","batch":"X2"}',
    isError: false,
    source: "simulated",
  });
  assert.equal(faux.state.callCount, calls);
});
