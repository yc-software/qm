import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStrategy } from "../src/memory/strategy.ts";
import { AGENT_ONLY_PROMPT_LINES, createAgentOnlyStrategy } from "../src/memory/strategies/agent-only.ts";

test("agent-only strategy: no automatic extraction, curation guidance in promptLines", () => {
  const strategy = createAgentOnlyStrategy();
  assert.equal(strategy.onTurnEnd, undefined);
  assert.deepEqual(strategy.promptLines?.(), AGENT_ONLY_PROMPT_LINES);
});

test("createMemoryStrategy('agent-only') returns the agent-only strategy", () => {
  const agent = {} as never;
  const memory = {} as never;
  const { strategy } = createMemoryStrategy("agent-only", { agent, memory });
  assert.equal(strategy.onTurnEnd, undefined);
  assert.deepEqual(strategy.promptLines?.(), AGENT_ONLY_PROMPT_LINES);
});
