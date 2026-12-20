import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryStrategy, parseMemoryStrategyKind } from "../src/memory/strategy.ts";
import { createPerTurnStrategy, MEMORY_EXTRACTION_PROMPT } from "../src/memory/strategies/per-turn.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import type { ModelUtilities } from "../src/agent/agent.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { settle } from "./support/settle.ts";
import { personalScope } from "../src/types.ts";
import { startMemoryCapture } from "../src/core/orchestrator/settle.ts";
import { testTenant } from "./support/test-tenant.ts";

const SCOPE = "user:U1";

function freshMemory() {
  return { memory: createPostgresMemoryService(testDatabaseUrl()) };
}

test("per-turn via oneShot sends the extraction prompt + the exact user/reply framing the old extractor sent", async () => {
  const calls: Array<{ system: string; prompt: string }> = [];
  const agent: ModelUtilities = {
    oneShot(system, prompt) {
      calls.push({ system, prompt });
      return Promise.resolve(
        JSON.stringify([
          { text: "Prefers terse replies", sensitivity: "ordinary" },
          { text: "Working on the Q3 launch", sensitivity: "ordinary" },
        ]),
      );
    },
  };
  const { memory } = freshMemory();
  const strategy = createPerTurnStrategy({ agent, memory });
  await strategy.onTurnEnd!({ scopeId: SCOPE, input: "hi", reply: "hello" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.system, MEMORY_EXTRACTION_PROMPT);
  assert.equal(calls[0]!.prompt, "User said:\nhi\n\nAssistant replied:\nhello");
  const body = await memory.read(SCOPE);
  assert.match(body, /Prefers terse replies/);
  assert.match(body, /Working on the Q3 launch/);
  assert.doesNotMatch(body, /not a bullet/);
});

test("per-turn swallows extraction failures and captures nothing", async () => {
  const agent: ModelUtilities = {
    oneShot: () => Promise.reject(new Error("model down")),
  };
  const { memory } = freshMemory();
  const strategy = createPerTurnStrategy({ agent, memory });
  await strategy.onTurnEnd!({ scopeId: SCOPE, input: "hi", reply: "hello" });
  assert.equal(await memory.read(SCOPE), "", "nothing captured");
});

test("per-turn captures entries with text and nothing from empty or malformed output", async () => {
  const mixed = JSON.stringify([{ text: "a", sensitivity: "ordinary" }, { text: "b" }, { text: "" }]);
  const cases: Array<[string, string[]]> = [
    [mixed, ["a", "b"]],
    ["[]", []],
    ["", []],
    ["not json", []],
  ];
  for (const [out, expected] of cases) {
    const { memory } = freshMemory();
    const strategy = createPerTurnStrategy({ agent: { oneShot: () => Promise.resolve(out) }, memory });
    await strategy.onTurnEnd!({ scopeId: SCOPE, input: "hi", reply: "hello" });
    const body = await memory.read(SCOPE);
    assert.deepEqual(body ? body.split("\n").map((line) => line.replace(/^- \(\S+\) /, "")) : [], expected, out);
  }
});

test("MEMORY_STRATEGY parsing: per-turn is the default, agent-only disables post-turn extraction", () => {
  assert.equal(parseMemoryStrategyKind(undefined), "per-turn");
  assert.equal(parseMemoryStrategyKind("per-turn"), "per-turn");
  assert.equal(parseMemoryStrategyKind("bogus"), "per-turn");
  assert.equal(parseMemoryStrategyKind("agent-only"), "agent-only");

  const { memory } = freshMemory();
  const agent = createMockAgent();
  assert.equal(createMemoryStrategy("agent-only", { agent, memory }).strategy.onTurnEnd, undefined);
  assert.ok(createMemoryStrategy("per-turn", { agent, memory }).strategy.onTurnEnd);
});

test("automatic capture carries the full turn and delivery context", async () => {
  const captures: Array<Parameters<ReturnType<typeof freshMemory>["memory"]["capture"]>> = [];
  const { memory } = freshMemory();
  const wrapped = {
    ...memory,
    async capture(...args: Parameters<typeof memory.capture>) {
      captures.push(args);
      return memory.capture(...args);
    },
  };
  const strategy = createPerTurnStrategy({
    agent: { oneShot: () => Promise.resolve(JSON.stringify([{ text: "Durable fact" }])) },
    memory: wrapped,
  });
  await strategy.onTurnEnd!({
    scopeId: SCOPE,
    conversationScopeId: "channel:C1",
    actorId: "U1",
    sessionId: "session-1",
    idempotencyKey: "run-1",
    input: "question",
    reply: "answer",
  });
  assert.deepEqual(captures[0]?.[3], { actorId: "U1", context: "conversation" });
  assert.deepEqual(captures[0]?.[4], {
    mode: "automatic",
    sensitivities: ["unknown"],
    conversationScopeId: "channel:C1",
    input: "question",
    reply: "answer",
    sessionId: "session-1",
    idempotencyKey: "run-1",
  });
});
test("turns of one session answered to different audiences are captured apart, each under its own audience", async () => {
  const captures: Array<Parameters<ReturnType<typeof freshMemory>["memory"]["capture"]>> = [];
  const { memory } = freshMemory();
  const wrapped = {
    ...memory,
    async capture(...args: Parameters<typeof memory.capture>) {
      captures.push(args);
      return memory.capture(...args);
    },
  };
  const strategy = createPerTurnStrategy({
    agent: { oneShot: () => Promise.resolve(JSON.stringify([{ text: "Durable fact" }])) },
    memory: wrapped,
    captureQuietMs: 30,
  });
  const turn = { scopeId: personalScope("U1"), actorId: "U1", sessionId: "session-1", reply: "answer" };
  await strategy.onTurnEnd!({ ...turn, audienceScopeId: personalScope("U1"), input: "private question" });
  await strategy.onTurnEnd!({ ...turn, input: "question answered to a channel" });
  await settle(async () => captures.length === 2);

  assert.deepEqual(
    captures
      .map(([, , , , context]) => ({ input: context?.input, audienceScopeId: context?.audienceScopeId }))
      .sort((x, y) => String(x.input).localeCompare(String(y.input))),
    [
      { input: "private question", audienceScopeId: personalScope("U1") },
      { input: "question answered to a channel", audienceScopeId: undefined },
    ],
  );
});

test("automatic capture unions shown room sources across bursts, dedupes, and snapshots at turn end", async () => {
  const { memory } = freshMemory();
  const dm = personalScope("U1");
  await memory.capture(dm, ["Yard lead is Sam"], Date.now(), undefined, {
    mode: "explicit",
    sensitivities: ["ordinary"],
  });
  const strategy = createPerTurnStrategy({
    agent: {
      oneShot: async () =>
        JSON.stringify([
          { text: "Yard lead is Sam", sensitivity: "ordinary" },
          { text: "New room note", sensitivity: "ordinary" },
        ]),
    },
    memory,
    captureQuietMs: 25,
  });
  const pendingCaptures = new Map<string, Promise<void>>();
  const shown = new Set(["channel:eng", "channel:lineage"]);
  const base = {
    tenant: testTenant,
    deps: { errors: { record() {} } } as never,
    actor: { id: "U1", type: "internal" as const },
    session: { id: "s1" } as never,
    scopeId: dm,
    memoryScopeId: dm,
    audienceScopeId: dm,
    memoryPolicy: { recall: "visible" as const, capture: "writable" as const, card: "on" as const },
    pendingCaptures,
    onTurnEnd: strategy.onTurnEnd,
    pausing: false,
    cancelStopped: false,
    personConversationTurn: true,
    useMemory: true,
    reply: "ok",
    spine: {} as never,
  };
  startMemoryCapture({ ...base, input: { runId: "t1" } as never, turnInput: "t1", shownRoomSources: shown });
  shown.add("channel:after");
  startMemoryCapture({
    ...base,
    input: { runId: "t2" } as never,
    turnInput: "t2",
    shownRoomSources: new Set(["group:ops"]),
  });
  await settle(async () => (await memory.facts!(dm)).length === 2);
  const byText = new Map((await memory.facts!(dm)).map((fact) => [fact.text, fact.sources]));
  assert.deepEqual(byText.get("Yard lead is Sam"), [dm, "channel:eng", "channel:lineage", "group:ops"]);
  assert.deepEqual(byText.get("New room note"), [dm, "channel:eng", "channel:lineage", "group:ops"]);
});
