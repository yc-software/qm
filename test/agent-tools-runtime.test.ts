import { test } from "node:test";
import { createGoalRecord } from "../src/agent/goal.ts";
import assert from "node:assert/strict";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { personalScope } from "../src/types.ts";
import { type Emitted, call, fakeToolContext, sink, textOut } from "./support/agent-tools-fixtures.ts";

test("runtime persists its decision before terminating and blocks later effects", async () => {
  const events: Emitted[] = [];
  let release!: () => void;
  const persisted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const choice = { modelId: "gpt-6-astra" };
  const ref: ToolContextRef = {
    current: { ...fakeToolContext(), runtime: async () => ({ ok: true, handoff: { choice, lifetime: "task" } }) },
    scopeLabel: personalScope("U1"),
    runtimeActorId: "U1",
    emit: async (e) => {
      const stored = await sink(events)(e);
      if (e.kind === "ToolResult") await persisted;
      return stored;
    },
  };
  const tools = createAgentTools(ref);
  const pending = call(
    tools.find((t) => t.name === "runtime"),
    { action: "set", model: "Astra" },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ref.runtimeHandoff, undefined);
  const blocked = (await call(
    tools.find((t) => t.name === "files"),
    { action: "write", name: "should-not-exist", data: "x" },
  )) as { terminate: boolean };
  assert.equal(blocked.terminate, false);
  release();
  const result = (await pending) as { terminate: boolean };
  assert.equal(result.terminate, true);
  assert.deepEqual(ref.runtimeHandoff, { choice, lifetime: "task" });
  assert.equal(events.filter((e) => e.kind === "ToolResult").length, 1);
  assert.equal(events.at(-1)?.body.actorId, "U1");
});

test("runtime get persists the active runtime beside a result too long to show in full", async () => {
  const events: Emitted[] = [];
  const active = { modelId: "claude-sonnet-5" };
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      runtime: async () => ({ ok: true, active, modelCatalog: { big: "x".repeat(200_000) } }),
    },
    scopeLabel: personalScope("U1"),
    emit: sink(events),
  };
  await call(
    createAgentTools(ref).find((t) => t.name === "runtime"),
    { action: "get" },
  );
  const persisted = events.find((e) => e.kind === "ToolResult")!;
  assert.deepEqual(persisted.body.runtimeActive, active);
  assert.ok(String(persisted.text).length < 200_000);
});

test("runtime persistence failure does not latch a handoff", async () => {
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      runtime: async () => ({
        ok: true,
        handoff: { choice: { modelId: "gpt-6-astra" }, lifetime: "task" },
      }),
    },
    scopeLabel: personalScope("U1"),
    emit: async (e) => {
      if (e.kind === "ToolResult") throw new Error("disk failed");
      return undefined;
    },
  };
  await assert.rejects(
    () =>
      call(
        createAgentTools(ref).find((t) => t.name === "runtime"),
        { action: "set", model: "Astra" },
      ),
    /disk failed/,
  );
  assert.equal(ref.runtimeHandoff, undefined);
  assert.equal(ref.runtimeMutationPending, false);
});

test("runtime pending mutation drains existing calls without premature termination", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let selected = false;
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      runtime: async (request) => {
        if (request.action === "get") {
          await held;
          return { ok: true };
        }
        selected = true;
        return { ok: false, error: "unavailable" };
      },
    },
  };
  const runtime = createAgentTools(ref).find((t) => t.name === "runtime");
  const first = call(runtime, { action: "get" });
  const second = call(runtime, { action: "set", model: "Astra" });
  const third = (await call(runtime, { action: "get" })) as { terminate?: boolean };
  assert.equal(selected, false);
  assert.equal(third.terminate, false);
  release();
  await Promise.all([first, second]);
  assert.equal(selected, true);
  assert.equal(ref.runtimeHandoff, undefined);
  assert.equal(ref.runtimeMutationPending, false);
});

test("runtime inspection is read-only but runtime changes cannot escape read-only or active goals", async () => {
  let mutations = 0;
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      runtime: async (request) => {
        if (request.action !== "get") mutations++;
        return { ok: true };
      },
    },
  };
  const runtime = createAgentTools(ref, { readOnly: true }).find((t) => t.name === "runtime");
  assert.match(textOut(await call(runtime, { action: "get" })), /"ok":true/);
  assert.match(textOut(await call(runtime, { action: "set", model: "Astra" })), /read_only/);
  const tools = createAgentTools(ref);
  await call(
    tools.find((t) => t.name === "goal"),
    { action: "create", objective: "finish the work" },
  );
  assert.match(
    textOut(
      await call(
        tools.find((t) => t.name === "runtime"),
        { action: "set", model: "Astra" },
      ),
    ),
    /goal.*unfinished/,
  );
  assert.equal(mutations, 0);
});

test("a queued runtime change cannot mutate after cancellation while draining tools", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  let selected = false;
  const ref: ToolContextRef = {
    abortSignal: controller.signal,
    current: {
      ...fakeToolContext(),
      runtime: async (request) => {
        if (request.action === "get") {
          await held;
          return { ok: true };
        }
        selected = true;
        return { ok: true };
      },
    },
  };
  const runtime = createAgentTools(ref).find((t) => t.name === "runtime");
  const first = call(runtime, { action: "get" });
  const second = call(runtime, { action: "set", model: "Astra", lifetime: "scope" });
  controller.abort();
  release();
  await Promise.allSettled([first, second]);
  assert.equal(selected, false);
  assert.equal(ref.runtimeHandoff, undefined);
});

test("context recovery drains in-flight effects, preserves an active goal, and blocks subsequent calls", async () => {
  const gate = Promise.withResolvers<void>();
  const events: Emitted[] = [];
  let effects = 0;
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      execute: async () => {
        effects++;
        await gate.promise;
        return { stdout: "done", stderr: "", code: 0, timedOut: false };
      },
    },
    scopeLabel: personalScope("U1"),
    goal: createGoalRecord({ objective: "finish verification" }),
    emit: sink(events),
  };
  const goal = structuredClone(ref.goal);
  const tools = createAgentTools(ref);
  const first = call(
    tools.find((t) => t.name === "execute"),
    { command: "echo done", purpose: "Test effect" },
  );
  await new Promise((resolve) => setImmediate(resolve));
  const recovery = call(
    tools.find((t) => t.name === "context"),
    { action: "compact", mode: "recent" },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    events.some((e) => e.tool === "context"),
    false,
  );
  await call(
    tools.find((t) => t.name === "execute"),
    { command: "echo duplicate", purpose: "Test barrier" },
  );
  assert.equal(effects, 1);
  gate.resolve();
  await first;
  assert.equal(((await recovery) as { terminate: boolean }).terminate, true);
  assert.deepEqual(ref.runtimeHandoff, { context: "recent" });
  assert.deepEqual(ref.goal, goal);
  assert.equal(events.at(-1)!.tool, "context");
  assert.equal(events.filter((e) => e.kind === "ToolResult" && e.tool === "execute").length, 1);
});

for (const cancel of [false, true]) {
  test(`context recovery cannot latch after ${cancel ? "cancellation" : "persistence failure"}`, async () => {
    const gate = Promise.withResolvers<void>();
    const abort = new AbortController();
    const ref: ToolContextRef = {
      current: fakeToolContext(),
      scopeLabel: personalScope("U1"),
      abortSignal: abort.signal,
      runtimeInFlight: new Set([gate.promise]),
      emit: async (entry) => {
        if (!cancel && entry.kind === "ToolResult") throw new Error("write failed");
        return undefined;
      },
    };
    const tool = createAgentTools(ref).find((t) => t.name === "context");
    const recovery = call(tool, { action: "compact", mode: "recent" });
    if (cancel) abort.abort();
    gate.resolve();
    if (cancel) await recovery;
    else await assert.rejects(recovery, /write failed/);
    assert.equal(ref.runtimeHandoff, undefined);
    assert.equal(ref.runtimeMutationPending, false);
    if (cancel) assert.equal(ref.stoppedCalls?.size, 1);
  });
}

test("context recovery is not available in read-only mode", () => {
  assert.ok(!createAgentTools({ current: fakeToolContext() }, { readOnly: true }).some((t) => t.name === "context"));
});
