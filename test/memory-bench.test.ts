import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStrategy } from "../src/memory/strategy.ts";
import { readFixtures } from "../src/util/judge-bench.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import {
  parseBenchConversation,
  renderJudgeInput,
  replayConversation,
  type BenchConversation,
} from "../src/memory/bench.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const FIXTURE_DIR = fileURLToPath(new URL("./memory-bench/conversations/", import.meta.url));

test("every bench fixture parses and has at least two turns", () => {
  const fixtures = readFixtures(FIXTURE_DIR, (raw, f) => ({ f, conv: parseBenchConversation(raw, f) }));
  assert.ok(fixtures.length >= 5, "fixed conversation set exists");
  for (const { f, conv } of fixtures) {
    assert.ok(conv.turns.length >= 2, `${f} has a real conversation`);
    assert.equal(`${conv.id}.json`, f, `${f} id matches filename`);
  }
});

test("parseBenchConversation rejects malformed input", () => {
  assert.throws(() => parseBenchConversation({ id: "x" }, "x.json"));
  assert.throws(() => parseBenchConversation({ id: "x", description: "d", turns: [{ input: "hi" }] }, "x.json"));
});

test("replayConversation runs every turn through the strategy and writes the notebook", async () => {
  const memory = createPostgresMemoryService(testDatabaseUrl());
  const { strategy } = createMemoryStrategy("per-turn", { agent: createMockAgent(), memory });
  const conv: BenchConversation = {
    id: "t",
    description: "test",
    turns: [
      { input: "remember that I own the billing service", reply: "ok" },
      { input: "remember that I prefer terse replies", reply: "ok" },
    ],
  };
  await replayConversation(strategy, "user:U1", conv);
  const notebook = await memory.read("user:U1");
  assert.match(notebook, /billing service/);
  assert.match(notebook, /terse replies/);
});

test("replayConversation tolerates strategies with no automatic capture (agent-only)", async () => {
  const memory = createPostgresMemoryService(testDatabaseUrl());
  const { strategy } = createMemoryStrategy("agent-only", { agent: createMockAgent(), memory });
  const conv: BenchConversation = { id: "t", description: "test", turns: [{ input: "hi", reply: "yo" }] };
  await replayConversation(strategy, "user:U1", conv);
  assert.equal(await memory.read("user:U1"), "");
});

test("renderJudgeInput includes the transcript and marks an empty notebook", () => {
  const conv: BenchConversation = { id: "t", description: "d", turns: [{ input: "a", reply: "b" }] };
  const out = renderJudgeInput(conv, "");
  assert.match(out, /USER: a/);
  assert.match(out, /ASSISTANT: b/);
  assert.match(out, /\(empty\)/);
});
