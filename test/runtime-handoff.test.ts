import { swarmFixture } from "./support/swarm-fixture.ts";
import { withResolvedRuntime, resolveRuntimeChoice } from "../src/agent/runtime-choice.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelBilling } from "../src/model/model-route.ts";
import { randomUUID } from "node:crypto";
import { createMockAgent } from "./support/mock-agent.ts";
import { estimateHistoryTokens } from "../src/agent/context-compaction.ts";
import type { Agent } from "../src/agent/agent.ts";
import type { TeamStore } from "../src/teams/teams.ts";
import { actor, conv, PERSONAL, buildOrchestrator, user, seed, turn } from "./support/context-compaction.ts";

test("runtime handoff continues once with saved results under the original run and remaining deadline", async () => {
  const base = createMockAgent();
  const seen: import("../src/agent/agent.ts").AgentTurnInput[] = [];
  const choice = { modelId: "gpt-6-astra", effortLevel: "high", fastMode: false };
  const agent: Agent = {
    ...base,
    runTurn: async (input) => {
      seen.push(input);
      if (seen.length === 1) {
        await input.emit({ kind: "UserMessage", text: input.input });
        await input.emit({
          kind: "ToolResult",
          tool: "runtime",
          callId: `runtime-${input.runId}`,
          body: { actorId: actor.id, runtimeHandoff: { choice, lifetime: "task" } },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { reply: "must not be delivered", runtimeHandoff: { choice, lifetime: "task" }, modelCalls: 1 };
      }
      assert.deepEqual(input.runtime, choice);
      assert.equal(input.runId, "runtime-run");
      assert.ok(input.history.some((e) => e.kind === "ToolResult"));
      assert.ok(input.turnWallClockMs! < seen[0]!.turnWallClockMs!);
      await input.emit({ kind: "AgentMessage", text: "continued" });
      return { reply: "continued", modelCalls: 1 };
    },
  };
  const { orch, sessions } = buildOrchestrator(agent, undefined, { defaultTurnWallClockMs: 60000 });
  await orch.handleTurn({ ...turn("switch then finish"), runId: "runtime-run", surfaceTools: false });
  assert.equal(seen.length, 2);
  const session = await sessions.getByThread(conv.threadRef);
  const entries = await sessions.getItems(session!.id);
  assert.deepEqual(
    entries.filter((e) => e.kind === "AgentMessage").map((e) => e.text),
    ["continued"],
  );
});

test("an interruption between runtime segments leaves the turn stopped", async () => {
  const cancel = new AbortController();
  const { orch } = buildOrchestrator({
    ...createMockAgent(),
    runTurn: async () => (cancel.abort(), { reply: "", runtimeHandoff: { context: "recent" }, modelCalls: 1 }),
  });
  assert.equal(
    (await orch.handleTurn({ ...turn("switch"), cancel: cancel.signal, surfaceTools: false })).stopped,
    true,
  );
});

test("runtime handoff cannot restart a stopped task", async () => {
  const base = createMockAgent();
  let calls = 0;
  const agent: Agent = {
    ...base,
    runTurn: async () => {
      calls++;
      return {
        reply: "",
        stopped: true,
        runtimeHandoff: { choice: { modelId: "gpt-6-astra" }, lifetime: "task" },
      };
    },
  };
  const { orch } = buildOrchestrator(agent);
  await orch.handleTurn({ ...turn("switch"), surfaceTools: false });
  assert.equal(calls, 1);
});

test("a retry restores a committed runtime decision after the resumed segment crashes, without replaying the selection", async () => {
  const base = createMockAgent();
  const choice = { modelId: "gpt-6-astra" };
  let calls = 0;
  const agent: Agent = {
    ...base,
    runTurn: async (input) => {
      calls++;
      if (calls === 1) {
        await input.emit({ kind: "UserMessage", text: input.input });
        await input.emit({
          kind: "ToolResult",
          tool: "runtime",
          callId: `runtime-${input.runId}`,
          body: { actorId: actor.id, runtimeHandoff: { choice, lifetime: "task" } },
        });
        return { reply: "", runtimeHandoff: { choice, lifetime: "task" } };
      }
      assert.deepEqual(input.runtime, choice);
      if (calls === 2) throw new Error("worker died during resume");
      return { reply: "resumed" };
    },
  };
  const { orch } = buildOrchestrator(agent);
  const input = { ...turn("switch and finish"), runId: randomUUID(), surfaceTools: false };
  await assert.rejects(() => orch.handleTurn(input), /worker died/);
  await orch.handleTurn({ ...input, attempt: 2 });
  assert.equal(calls, 3);
});

test("a person's fires may switch their task runtime and each fire starts fresh", async () => {
  const base = createMockAgent();
  const active = { modelId: "claude-sonnet-5", effortLevel: "high", fastMode: false };
  const outcomes: { surface: string; ok: boolean }[] = [];
  let resumed = 0;
  const agent: Agent = {
    ...base,
    runTurn: async (input) => {
      if (input.runtime?.modelId === "gpt-6-astra") {
        resumed++;
        return { reply: "handled" };
      }
      const result = await input.runtimeControl!(active, { action: "set", model: "Astra" });
      outcomes.push({ surface: input.input, ok: result.ok });
      if (result.ok && result.handoff) {
        await input.emit({
          kind: "ToolResult",
          tool: "runtime",
          callId: `runtime-${input.runId}`,
          body: { actorId: actor.id, runtimeHandoff: result.handoff },
        });
        return { reply: "", runtimeHandoff: result.handoff };
      }
      return { reply: "denied" };
    },
  };
  const { orch } = buildOrchestrator(agent);
  for (const surface of ["cron", "webhook"]) {
    await orch.handleTurn({
      ...turn(surface),
      surface,
      origin: { kind: "automation" },
      runId: surface + "-run",
      surfaceTools: false,
    });
  }
  await orch.handleTurn({
    ...turn("ambient"),
    surface: "cron",
    origin: { kind: "ambient" },
    runId: "ambient-run",
    surfaceTools: false,
  });
  await orch.handleTurn({
    ...turn("next fire"),
    surface: "cron",
    origin: { kind: "automation" },
    runId: "next-cron-run",
    surfaceTools: false,
  });
  assert.deepEqual(
    outcomes.map((x) => x.ok),
    [true, true, true],
  );
  assert.equal(resumed, 3);
});

test("cron and loop dispatch use purpose defaults while task handoffs and later fires stay isolated", async () => {
  const base = createMockAgent();
  const category = { modelId: "gpt-6-astra", effortLevel: "low", fastMode: true };
  const handoff = { ...category, modelId: "gpt-6-sol", fastMode: false };
  const seen: import("../src/agent/agent.ts").RuntimeChoice[] = [];
  const adapter: Agent = {
    ...base,
    runTurn: async (input) => {
      seen.push(input.runtime as typeof category);
      const state = await input.runtimeControl!(input.runtime as typeof category, { action: "get" });
      assert.ok(state.ok);
      assert.deepEqual(state.effective, category);
      if (seen.length === 1) return { reply: "", runtimeHandoff: { choice: handoff, lifetime: "task" } };
      return { reply: "done" };
    },
  };
  const router = withResolvedRuntime(
    adapter,
    (input) =>
      resolveRuntimeChoice(
        built.config,
        "org:default-org",
        input.scopeLabel,
        category,
        input.runtime,
        undefined,
        input.runtimePurpose,
      ),
    async () => {
      throw new Error("no compaction in this test");
    },
  );
  const built = buildOrchestrator(router);
  await built.config.setRuntimeSelection(PERSONAL, {
    modelId: "claude-sonnet-5",
    effortLevel: "high",
  });
  await built.config.setPurposeRuntime("cron", category);
  for (const surface of ["cron", "loop"]) {
    const result = await built.orch.handleTurn({
      ...turn(surface),
      surface,
      origin: { kind: "automation" },
      runId: surface,
      surfaceTools: false,
    });
    assert.equal(result.status, "ok");
  }
  assert.deepEqual(seen, [category, handoff, category]);
});

test("human child continuations respect non-fast category defaults", async () => {
  const base = createMockAgent();
  const category = { modelId: "gpt-6-astra", effortLevel: "low", fastMode: false };
  const seen: unknown[] = [];
  const adapter: Agent = {
    ...base,
    runTurn: async (input) => {
      seen.push(input.runtime);
      return { reply: "done" };
    },
  };
  const router = withResolvedRuntime(
    adapter,
    (input) =>
      resolveRuntimeChoice(
        built.config,
        "org:default-org",
        input.scopeLabel,
        category,
        input.runtime,
        undefined,
        input.runtimePurpose,
      ),
    async () => {
      throw new Error("no compaction in this test");
    },
  );
  const built = buildOrchestrator(router);
  await built.config.setInteractiveFastMode(true);
  await built.config.setPurposeRuntime("subagent", category);
  const parent = await built.sessions.getOrCreateByThread("parent", "dm", PERSONAL);
  const child = await built.sessions.getOrCreateByThread("subagent:review", "dm", PERSONAL);
  await built.sessions.setParentSession(child.id, parent.id);
  await built.orch.handleTurn({
    surface: "web",
    actor,
    conversation: { ...conv, threadRef: child.threadRef },
    origin: { kind: "human" },
    text: "continue",
    surfaceTools: false,
  });
  assert.deepEqual(seen, [category]);
});

test("verified swarm workers resolve their own defaults instead of copying the root runtime, keeping handoffs", async () => {
  const inherited = { modelId: "claude-opus-5", effortLevel: "high", fastMode: true };
  const category = { modelId: "gpt-6-astra", effortLevel: "low", fastMode: false };
  const handoff = { ...category, modelId: "gpt-6-sol" };
  for (const configured of [false, true]) {
    const f = await swarmFixture({
      runtime: {
        model: inherited.modelId,
        thinkingLevel: inherited.effortLevel,
        fastMode: inherited.fastMode,
      },
    });
    const [peer] = await f.service.spawn(f.caller, { requestId: "initial", text: "work" });
    await f.service.sweep();
    const worker = await f.workerCaller(peer!.id);
    assert.equal(worker.kind, "agent");
    if (worker.kind !== "agent") throw new Error("expected worker");
    const run = (await f.runs.get(worker.claims.runId!))!;
    const base = createMockAgent();
    const seen: unknown[] = [];
    const adapter: Agent = {
      ...base,
      runTurn: async (input) => {
        seen.push(input.runtime);
        if (seen.length === 1) return { reply: "", runtimeHandoff: { choice: handoff, lifetime: "task" } };
        return { reply: "done" };
      },
    };
    const router = withResolvedRuntime(
      adapter,
      (input) =>
        resolveRuntimeChoice(
          built.config,
          "org:default-org",
          input.scopeLabel,
          inherited,
          input.runtime,
          undefined,
          input.runtimePurpose,
        ),
      async () => {
        throw new Error("no compaction in this test");
      },
    );
    const built = buildOrchestrator(router, undefined, { swarm: f });
    if (configured) await built.config.setPurposeRuntime("subagent", category);
    const result = await built.orch.handleTurn({ ...run.request, runId: run.id });
    assert.equal(result.status, "ok");
    assert.deepEqual(seen, [configured ? category : { modelId: inherited.modelId }, handoff]);
    assert.equal(run.request.model, undefined, "workers do not copy the root runtime");
  }
});

test("a teamed owner's swarm worker can start its default computer mid-turn", async () => {
  const f = await swarmFixture();
  const [peer] = await f.service.spawn(f.caller, { requestId: "initial", text: "work" });
  await f.service.sweep();
  const worker = await f.workerCaller(peer!.id);
  if (worker.kind !== "agent") throw new Error("expected worker");
  const run = (await f.runs.get(worker.claims.runId!))!;
  const team = { id: "eng", name: "Eng", isolatedInOpen: false, configured: false, present: new Set(["alice"]) };
  const teams: TeamStore = {
    list: async () => [],
    forTurn: async () => [team],
    isMember: async (_tenant, id) => id === "alice",
    memberTeams: async (_tenant, id, ids) => new Set(id === "alice" ? ids : []),
    memberPrincipalIds: async () => ["alice"],
    namesByIds: async () => new Map([["eng", "Engineering"]]),
    apply: async () => {},
  };
  const base = createMockAgent();
  const agent: Agent = {
    ...base,
    runTurn: async (turn) => {
      const result = await turn.tools.execute("true");
      return { reply: `exit ${result.code}` };
    },
  };
  const built = buildOrchestrator(agent, undefined, { swarm: f, teams });
  const result = await built.orch.handleTurn({ ...run.request, runId: run.id });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.reply, "exit 0");
  assert.equal(f.provisioned.at(-1), `sandbox-${peer!.sandboxId}`);
});

test("swarm workers keep the runtime chosen at spawn over the category and scope defaults", async () => {
  const inherited = { modelId: "claude-opus-5", effortLevel: "high", fastMode: true };
  const category = { modelId: "gpt-6-astra", effortLevel: "low", fastMode: false };
  for (const configured of [false, true]) {
    const f = await swarmFixture({
      runtime: {
        model: inherited.modelId,
        thinkingLevel: inherited.effortLevel,
        fastMode: inherited.fastMode,
      },
    });
    const [full] = await f.service.spawn(f.caller, {
      requestId: "full",
      text: "work",
      model: "gpt-6-sol",
      effort: "medium",
      fastMode: false,
    });
    const [partial] = await f.service.spawn(f.caller, { requestId: "partial", text: "work", effort: "medium" });
    await f.service.sweep();
    const seen = new Map<string, unknown>();
    for (const peer of [full!, partial!]) {
      const worker = await f.workerCaller(peer.id);
      if (worker.kind !== "agent") throw new Error("expected worker");
      const run = (await f.runs.get(worker.claims.runId!))!;
      const base = createMockAgent();
      const adapter: Agent = {
        ...base,
        runTurn: async (input) => {
          seen.set(peer.id, input.runtime);
          return { reply: "done" };
        },
      };
      const router = withResolvedRuntime(
        adapter,
        (input) =>
          resolveRuntimeChoice(
            built.config,
            "org:default-org",
            input.scopeLabel,
            inherited,
            input.runtime,
            undefined,
            input.runtimePurpose,
          ),
        async () => {
          throw new Error("no compaction in this test");
        },
      );
      const built = buildOrchestrator(router, undefined, { swarm: f });
      if (configured) await built.config.setPurposeRuntime("subagent", category);
      assert.equal((await built.orch.handleTurn({ ...run.request, runId: run.id })).status, "ok");
    }
    assert.deepEqual(seen.get(full!.id), {
      modelId: "gpt-6-sol",
      effortLevel: "medium",
      fastMode: false,
    });
    assert.deepEqual(
      seen.get(partial!.id),
      configured ? { ...category, effortLevel: "medium" } : { modelId: inherited.modelId, effortLevel: "medium" },
    );
  }
});

for (const explicit of [false, true]) {
  test(`${explicit ? "explicit" : "automatic"} recent recovery continues the request once and stays reduced next turn`, async () => {
    const base = createMockAgent();
    const seen: Parameters<Agent["runTurn"]>[0][] = [];
    let summaries = 0;
    let effects = 0;
    const agent: Agent = {
      ...base,
      compactHistory: async () => {
        summaries++;
        throw new Error("summary refused");
      },
      runTurn: async (input) => {
        seen.push(input);
        if (explicit && seen.length === 1) {
          await input.emit({ kind: "UserMessage", text: input.input });
          await input.emit({ kind: "ToolCall", tool: "files", callId: "effect", body: { action: "write" } });
          effects++;
          await input.emit({ kind: "ToolResult", tool: "files", callId: "effect", text: "stored" });
          await input.emit({
            kind: "ToolCall",
            tool: "context",
            callId: "reduce",
            body: { action: "compact", mode: "recent" },
          });
          await input.emit({ kind: "ToolResult", tool: "context", callId: "reduce", text: "requested" });
          return { reply: "not final", runtimeHandoff: { context: "recent" } };
        }
        if (seen.length === (explicit ? 2 : 1)) {
          assert.ok(estimateHistoryTokens(input.history) <= 600);
          assert.ok(input.history.some((e) => e.body.mode === "recent"));
          assert.ok(
            input.input.includes("finish the request") || input.history.some((e) => e.text === "finish the request"),
          );
          assert.ok(!JSON.stringify(input.history).includes("old excluded sentinel"));
          if (explicit) assert.ok(input.history.some((e) => e.callId === "effect"));
        }
        await input.emit({ kind: "AgentMessage", text: "finished" });
        return { reply: "finished" };
      },
    };
    const { orch, sessions } = buildOrchestrator(agent, 1000);
    const sid = await seed(
      sessions,
      explicit ? [] : Array.from({ length: 10 }, () => user("old excluded sentinel ".repeat(300))),
    );
    const before = await sessions.getItems(sid);
    const result = await orch.handleTurn({ ...turn("finish the request"), surfaceTools: false });
    assert.equal(result.status, "ok");
    assert.equal(result.reply, "finished");
    assert.equal(seen.length, explicit ? 2 : 1);
    assert.equal(summaries, explicit ? 0 : 1);
    assert.equal(effects, explicit ? 1 : 0);
    assert.deepEqual((await sessions.getItems(sid)).slice(0, before.length), before);
    assert.equal((await orch.handleTurn({ ...turn("what happened?"), surfaceTools: false })).status, "ok");
    assert.ok(!JSON.stringify(seen.at(-1)!.history).includes("old excluded sentinel"));
  });
}

test("retry recovery supplies an excluded request without rerunning its completed action", async () => {
  const base = createMockAgent();
  let mainCalls = 0;
  const agent: Agent = {
    ...base,
    compactHistory: async () => {
      throw new Error("summary refused");
    },
    runTurn: async (input) => {
      mainCalls++;
      assert.equal(input.input, "finish the stored request");
      assert.equal(input.continueTurn, undefined);
      assert.ok(!input.history.some((e) => e.kind === "UserMessage"));
      await input.emit({ kind: "AgentMessage", text: "resumed" });
      return { reply: "resumed" };
    },
  };
  const { orch, sessions } = buildOrchestrator(agent, 500);
  await seed(sessions, [
    user("finish the stored request"),
    { kind: "ToolCall", callId: "done", tool: "files", body: { action: "write" } },
    { kind: "ToolResult", callId: "done", tool: "files", body: { result: "stored ".repeat(1000) } },
  ]);
  const result = await orch.handleTurn({ ...turn("finish the stored request"), attempt: 2, surfaceTools: false });
  assert.equal(result.status, "ok");
  assert.equal(result.reply, "resumed");
  assert.equal(mainCalls, 1);
});

test("the agent is told when the inference source changes between turns, and only then", async () => {
  const environments: (string | undefined)[] = [];
  const adapter: Agent = {
    ...createMockAgent(),
    runTurn: async (input) => {
      environments.push(input.environment);
      return { reply: "done" };
    },
  };
  const choice = { modelId: "gpt-6-astra" };
  let paid: { source: string; billing: ModelBilling } = { source: "Shared gateway", billing: "model_gateway" };
  const router = withResolvedRuntime(
    adapter,
    () => choice,
    async () => choice,
    async () => paid,
  );
  const built = buildOrchestrator(router);
  for (const [source, billing] of [
    ["Shared gateway", "model_gateway"],
    ["Acme Labs", "model_gateway"],
    ["Company OpenAI key", "org_key"],
    ["Company OpenAI key", "org_key"],
  ] as const) {
    paid = { source, billing };
    assert.equal((await built.orch.handleTurn(turn("source"))).status, "ok");
  }
  assert.deepEqual(
    environments.map((text) => /was "Acme Labs", now "Company OpenAI key"/.test(text ?? "")),
    [false, false, true, false],
  );
});
