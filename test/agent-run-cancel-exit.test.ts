import { test } from "node:test";
import assert from "node:assert/strict";
import { findTrailingPartialTurn, reconcile, turnAtSeq } from "../src/core/turn-resume.ts";
import { createGoalRecord, type GoalRecord } from "../src/agent/goal.ts";
import { createAgent } from "../src/agent/agent-run.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { isAgentReply, stepMessage, storedItem, type Item } from "../src/sessions/items.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import { NeedsApproval } from "../src/tools/primitives.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const RUN_ID = "00000000-0000-4000-8000-000000000001";

function cancelTurn(
  sessionId: string,
  cancel: AbortSignal,
  sink: { entries: Item[] },
  overrides: Partial<AgentTurnInput> = {},
): AgentTurnInput {
  let seq = 0;
  return {
    session: { id: sessionId } as AgentTurnInput["session"],
    cancel,
    input: "do the thing",
    systemPrompt: "BASE",
    history: [],
    tools: {} as AgentTurnInput["tools"],
    scopeLabel: personalScope("tester") as AgentTurnInput["scopeLabel"],
    orgScopeId: "org:test" as AgentTurnInput["orgScopeId"],
    emit: async (item) => {
      const stored = storedItem(item, { sessionId, seq: seq++, createdAt: Date.now() });
      sink.entries.push(stored);
      return stored;
    },
    recordModelCall: () => {},
    ...overrides,
  };
}

function abortShapedError(): Error {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

test("a mid-prompt cancel takes the stopped exit and persists the stopped partial", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(abortShapedError());
        return;
      }
      signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true });
    })) as typeof globalThis.fetch;
  try {
    setTimeout(() => controller.abort(), 100);
    const result = await agent.runTurn(cancelTurn("cancel-exit-stop", controller.signal, sink));

    assert.equal(result.stopped, true, "the cancelled turn reports itself stopped");
    assert.equal(result.reply, "");
    assert.equal(
      sink.entries.filter(isAgentReply).length,
      0,
      "no placeholder assistant reply is recorded when the model wrote nothing",
    );
    const finalEntry = sink.entries.at(-1);
    assert.equal(finalEntry?.kind, "Stop");
    assert.deepEqual(finalEntry?.body, { reason: "because the run was cancelled" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a cancel that lands before the model request starts still stops the turn", { timeout: 10_000 }, async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  controller.abort();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(abortShapedError());
        return;
      }
      signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true });
    })) as typeof globalThis.fetch;
  try {
    const result = await agent.runTurn(cancelTurn("cancel-before-request", controller.signal, sink));

    assert.equal(result.stopped, true);
    assert.equal(result.reply, "");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a user Stop before the model writes anything records only the Stop and replies with nothing", async () => {
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }), signals });
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      void signals.send("user-stop-silent", { kind: "abort", reason: "by user" });
      init?.signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true });
    })) as typeof globalThis.fetch;
  try {
    const result = await agent.runTurn(
      cancelTurn("user-stop-silent", new AbortController().signal, sink, { runId: "user-stop-silent" }),
    );

    assert.equal(result.stopped, true);
    assert.equal(result.reply, "");
    assert.deepEqual(
      sink.entries.filter((entry) => entry.kind !== "UserMessage").map((entry) => [entry.kind, entry.body]),
      [["Stop", { reason: "by user" }]],
    );
  } finally {
    globalThis.fetch = realFetch;
    await agent.close?.();
  }
});

test("a genuine provider error racing a cancel still fails the turn instead of completing it as stopped", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "boom" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })) as typeof globalThis.fetch;
  try {
    await assert.rejects(
      agent.runTurn(
        cancelTurn("cancel-exit-error", controller.signal, sink, {
          recordLlmRequest: async () => controller.abort(),
        }),
      ),
      /boom|400|invalid_request_error/,
      "the unrelated failure surfaces as a turn error, not a stopped completion",
    );
    assert.equal(controller.signal.aborted, true, "the cancel landed before the turn chose its exit");
    assert.equal(
      sink.entries.some((entry) => entry.kind === "Stop"),
      false,
      "a turn that genuinely failed is not recorded as stopped",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textReplyEvents(text: string): Array<Record<string, unknown>> {
  return [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-test",
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

test("a cancel landing after the turn completed takes the normal exit, not the stopped hijack", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => sse(textReplyEvents("the finished answer"))) as typeof globalThis.fetch;
  try {
    const turn = cancelTurn("cancel-after-complete", controller.signal, sink);
    turn.recordLlmRequest = () => {
      controller.abort();
    };
    const result = await agent.runTurn(turn);
    assert.equal(result.stopped, undefined, "a completed turn is never rewritten into a stopped one");
    assert.equal(result.reply, "the finished answer");
    assert.equal(
      sink.entries.some((entry) => entry.kind === "Stop"),
      false,
      "a completed turn is not recorded as stopped",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Pi preserves the session's active goal when the worker cancels", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    controller.abort();
    throw abortShapedError();
  }) as typeof globalThis.fetch;
  const goal = createGoalRecord({
    objective: "resume after restart",
    floor: { minMs: 32_400_000 },
    capTokens: 50_000,
  });
  goal.tokensUsed = 1234;
  try {
    const saved: GoalRecord[] = [];
    const turn = cancelTurn("cancel-rehydrated-goal", controller.signal, sink, {
      goal: structuredClone(goal),
      saveGoal: async (record) => {
        saved.push(structuredClone(record));
      },
    });
    const result = await agent.runTurn(turn);
    assert.equal(result.stopped, true);
    assert.ok(
      sink.entries.every((entry) => entry.kind === "UserMessage" || entry.kind === "Stop"),
      "no goal snapshot entries",
    );
    const { activeMs, ...persisted } = saved.at(-1)!;
    assert.deepEqual(persisted, goal);
    assert.ok(activeMs! >= 0 && activeMs! < 60_000, "the cancelled turn banks only its own running time");
  } finally {
    globalThis.fetch = realFetch;
  }
});

function toolUseEvents(): Array<Record<string, unknown>> {
  const events = textReplyEvents("");
  events[1] = {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "read-memory", name: "memory", input: {} },
  };
  events[2] = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: JSON.stringify({ action: "read" }) },
  };
  events[4] = { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } };
  return events;
}

for (const shutdown of [false, true]) {
  test(`a cancel mid-tool ${shutdown ? "from shutdown leaves the turn open for resume" : "without shutdown records the stop marker"}`, async () => {
    const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
    const cancel = new AbortController();
    const shutdownSignal = new AbortController();
    const sink = { entries: [] as Item[] };
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      if (++calls === 1) return Promise.resolve(sse(toolUseEvents()));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(abortShapedError());
          return;
        }
        signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true });
      });
    }) as typeof globalThis.fetch;
    try {
      const turn = cancelTurn("cancel-mid-tool", cancel.signal, sink, {
        readOnly: false,
        shutdown: shutdownSignal.signal,
        tools: {
          memoryRead: async () => {
            if (shutdown) shutdownSignal.abort();
            cancel.abort();
            await new Promise((resolve) => setTimeout(resolve, 20));
            return "remembered facts";
          },
        } as unknown as AgentTurnInput["tools"],
      });
      const result = await agent.runTurn(turn);
      assert.equal(result.stopped, true);
      const entries = sink.entries.map((entry) =>
        entry.kind === "UserMessage" ? { ...entry, turnId: RUN_ID } : entry,
      );
      const kinds = entries.map((entry) => entry.kind);
      assert.deepEqual(kinds.slice(0, 3), ["UserMessage", "ToolCall", "ToolResult"]);
      const stoppedEntries = entries.filter((entry) => isAgentReply(entry) || entry.kind === "Stop");
      const partial = findTrailingPartialTurn(entries, RUN_ID);
      if (shutdown) {
        assert.deepEqual(stoppedEntries, [], "shutdown must not close the turn with a stop marker");
        assert.equal(entries[2]!.body.interrupted, true);
        assert.ok(partial, "the resumed attempt finds the open turn");
        assert.deepEqual(reconcile(entries, partial), { settleItems: [], resumed: true });
        assert.equal(turnAtSeq(entries, partial.userSeq)?.answer, undefined);
      } else {
        assert.equal(stoppedEntries.length, 1);
        assert.equal(stoppedEntries[0]!.kind, "Stop");
        assert.equal(partial, null, "a user-facing stop closes the turn");
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

function thinkingThenStall(signal: AbortSignal | null | undefined): Response {
  const events = textReplyEvents("Cache is warm.").slice(0, 1);
  events.push(
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "**Checking** the " } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "cache" } },
  );
  const body = events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => controller.error(abortShapedError()), { once: true });
      controller.enqueue(new TextEncoder().encode(body));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("reasoning streams before its thinking entry is persisted, and a cancel mid-reasoning persists it under the streamed id", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const streamed: Array<{ step: string; index: number; chunk: string; persistedSoFar: number }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    thinkingThenStall(init?.signal)) as typeof globalThis.fetch;
  try {
    const result = await agent.runTurn(
      cancelTurn("reasoning-stream", controller.signal, sink, {
        onReasoningDelta: (step, index, chunk) => {
          streamed.push({
            step,
            index,
            chunk,
            persistedSoFar: sink.entries.filter((e) => e.kind === "Reasoning").length,
          });
          if (chunk === "cache") controller.abort();
        },
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(streamed.map((s) => s.chunk).join(""), "**Checking** the cache");
    assert.ok(
      streamed.every((s) => s.persistedSoFar === 0),
      "reasoning is visible before the block is persisted",
    );
    const persisted = sink.entries.filter((e) => e.kind === "Reasoning");
    assert.equal(persisted.length, 1);
    const thinking = persisted[0]!;
    assert.equal(thinking.text, "**Checking** the cache");
    assert.deepEqual(
      new Set(streamed.map((s) => `${s.step}:${s.index}`)),
      new Set([`${String(stepMessage(thinking)?.id)}:${thinking.step}`]),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a cancel after the model has written some text records the partial as stopped by the run's cancel", async () => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const controller = new AbortController();
  const sink = { entries: [] as Item[] };
  const realFetch = globalThis.fetch;
  const head = textReplyEvents("the first half of an answer").slice(0, 3);
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        for (const event of head)
          stream.enqueue(encoder.encode(`event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`));
        init?.signal?.addEventListener("abort", () => stream.error(abortShapedError()), { once: true });
        setTimeout(() => controller.abort(), 100);
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
  }) as typeof globalThis.fetch;
  try {
    const result = await agent.runTurn(cancelTurn("cancel-exit-partial", controller.signal, sink));
    assert.equal(result.stopped, true);
    const partial = sink.entries.find(isAgentReply);
    assert.equal(partial?.text, "the first half of an answer");
    assert.equal(partial?.body.stopped, true);
    assert.equal(partial?.body.cancelled, true, "the partial records that the run's cancel stopped it");
  } finally {
    globalThis.fetch = realFetch;
  }
});

type CancelCtx = { cancel: AbortController; shutdown: AbortController; emit: AgentTurnInput["emit"] };
type CancelOver = Partial<AgentTurnInput> & { signals?: ReturnType<typeof createPostgresRunSignalStore> };
async function runCancel(
  id: string,
  onFetch: (init?: RequestInit) => Response | Promise<Response>,
  setup: (c: CancelCtx) => CancelOver,
) {
  const [cancel, shutdown, sink] = [new AbortController(), new AbortController(), { entries: [] as Item[] }];
  const base = cancelTurn(id, cancel.signal, sink);
  const { signals, ...over } = setup({ cancel, shutdown, emit: base.emit });
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }), ...(signals ? { signals } : {}) });
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((_u: string | URL | Request, init?: RequestInit) => (
    ++calls,
    Promise.resolve(onFetch(init))
  )) as typeof fetch;
  try {
    return { result: await agent.runTurn({ ...base, ...over }), entries: sink.entries, calls };
  } finally {
    globalThis.fetch = realFetch;
    if (signals) await agent.close?.();
  }
}

const sseOf = (blocks: Array<[unknown, unknown]>, stop_reason = "tool_use") => {
  const head = textReplyEvents("");
  const ev = blocks.flatMap(([content_block, delta], index) => [
    { type: "content_block_start", index, content_block },
    { type: "content_block_delta", index, delta },
    { type: "content_block_stop", index },
  ]);
  return sse([
    head[0]!,
    ...ev,
    { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 3 } },
    head.at(-1)!,
  ]);
};

const tb = (id: string, name: string, input: Record<string, unknown>): [unknown, unknown] => [
  { type: "tool_use", id, name, input: {} },
  { type: "input_json_delta", partial_json: JSON.stringify(input) },
];

test("a user Stop racing worker shutdown keeps stopScope and records Stop", async () => {
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const { result, entries } = await runCancel(
    "user-stop-racing-shutdown",
    (init) => {
      void signals.send("user-stop-racing-shutdown", { kind: "abort", reason: "by user" });
      return new Promise((_r, rej) =>
        init?.signal?.aborted
          ? rej(abortShapedError())
          : init?.signal?.addEventListener("abort", () => rej(abortShapedError()), { once: true }),
      );
    },
    ({ cancel, shutdown }) => ({
      signals,
      runId: "user-stop-racing-shutdown",
      shutdown: shutdown.signal,
      recordLlmRequest: () => (shutdown.abort(), cancel.abort()),
    }),
  );
  assert.deepEqual([result.stopped, result.interrupted, result.stopScope], [true, undefined, undefined]);
  assert.deepEqual(
    entries.filter((e) => e.kind !== "UserMessage").map((e) => [e.kind, e.body]),
    [["Stop", { reason: "by user" }]],
  );
});

test("a cancel interrupting reprompts, goals, or runtime barriers exits stopped, while silent completion stands", async () => {
  const draft = () => sse(textReplyEvents("Draft — with em dash"));
  const retry = async () => ({ action: "retry" as const, reason: "em dash", message: "Rewrite." });
  const hasEnd = (es: Item[]) => es.some((e) => isAgentReply(e) || e.kind === "Stop");
  const blk = (t: string, v: string): [unknown, unknown] => [
    { type: t, [t]: "" },
    { type: `${t}_delta`, [t]: v },
  ];
  const cmp = (id: string) => tb(id, "context", { action: "compact", mode: "recent" });
  const s5 = (r: Awaited<ReturnType<typeof runCancel>>) => [
    r.result.stopped,
    r.result.runtimeHandoff,
    r.result.reply,
    r.calls,
    r.entries.at(-1)?.kind,
  ];
  let blocks = 0;
  const r1 = await runCancel("c-reprompt", draft, ({ cancel }) => ({
    checkReply: retry,
    onTextBlockStart: () => {
      if (++blocks === 2) {
        cancel.abort();
        throw abortShapedError();
      }
    },
  }));
  const goalShut = ({ cancel, shutdown }: CancelCtx) => ({
    shutdown: shutdown.signal,
    goal: createGoalRecord({ objective: "audit" }),
    goalInbox: { receive: async () => (shutdown.abort(), cancel.abort(), []), acknowledge: async () => {} },
  });
  const r2 = await runCancel("c-goal", () => sse(textReplyEvents("Checked.")), goalShut);
  const f3 = () => sseOf([blk("thinking", "checking")], "end_turn");
  const r3 = await runCancel("c-empty", f3, ({ cancel, emit }) => ({
    emit: async (i) => (i.kind === "Reasoning" && cancel.abort(), emit(i)),
  }));
  const r4 = await runCancel("c-check", draft, ({ cancel, shutdown }) => ({
    shutdown: shutdown.signal,
    checkReply: async () => (shutdown.abort(), cancel.abort(), retry()),
  }));
  const f5 = () => sseOf([blk("text", "Compacting."), cmp("c1")]);
  const r5 = await runCancel("c-handoff", f5, ({ cancel, emit }) => ({
    readOnly: false,
    emit: async (i) => (i.kind === "ToolResult" && cancel.abort(), emit(i)),
  }));
  const f6 = () => sseOf([tb("e1", "execute", { command: "deploy", purpose: "test" }), cmp("c2")]);
  const r6 = await runCancel("c-barrier", f6, ({ cancel }) => ({
    readOnly: false,
    tools: {
      execute: async () => (cancel.abort(), Promise.reject(new NeedsApproval("deploy", "needs approval"))),
    } as unknown as AgentTurnInput["tools"],
  }));
  const f7 = () => sseOf([tb("s1", "finish_silently", { reason: "nothing new" })]);
  const r7 = await runCancel("c-silent", f7, ({ cancel }) => ({
    replyOptional: true,
    recordLlmRequest: () => cancel.abort(),
  }));
  assert.deepEqual([r1.result.stopped, r1.result.reply, r1.entries.at(-1)?.kind], [true, "", "Stop"]);
  assert.ok(r1.entries.some((e) => e.body.retracted === "em dash"));
  assert.deepEqual([r2.result.stopped, r2.calls, hasEnd(r2.entries)], [true, 1, false]);
  assert.deepEqual([r3.result.stopped, r3.result.reply, r3.calls, r3.entries.at(-1)?.kind], [true, "", 1, "Stop"]);
  assert.deepEqual([r4.result.stopped, r4.result.reply, hasEnd(r4.entries)], [true, "", false]);
  assert.deepEqual(s5(r5), [true, undefined, "", 1, "Stop"]);
  assert.deepEqual(s5(r6), [true, undefined, "", 1, "Stop"]);
  const r10 = await runCancel("c-silent-goal", f7, (c) => ({ replyOptional: true, ...goalShut(c) }));
  const f8 = () => sseOf([tb("s8", "finish_silently", { reason: "done" }), cmp("c8")]);
  const f8s = () =>
    sseOf([tb("e8", "execute", { command: "echo ok", purpose: "t" }), tb("s8", "finish_silently", {}), cmp("c8")]);
  const r8 = await runCancel("c-silent-shut", f8s, ({ cancel, shutdown }) => ({
    readOnly: false,
    replyOptional: true,
    shutdown: shutdown.signal,
    tools: {
      execute: async () => (
        await new Promise((r) => setTimeout(r, 10)),
        shutdown.abort(),
        cancel.abort(),
        { output: "ok", exitCode: 0 }
      ),
    } as unknown as AgentTurnInput["tools"],
  }));
  const r9 = await runCancel("c-silent-skip", f8, () => ({ readOnly: false, replyOptional: true }));
  const resOf = (r: Awaited<ReturnType<typeof runCancel>>, id: string) =>
    r.entries.find((e) => e.kind === "ToolResult" && e.callId === id);
  assert.deepEqual(
    [
      resOf(r6, "c2")?.body.stopped,
      resOf(r8, "c8")?.text,
      resOf(r8, "c8")?.body.stopped,
      resOf(r8, "c8")?.body.interrupted,
    ],
    [true, "Runtime change cancelled before execution.", true, undefined],
  );
  assert.deepEqual([resOf(r9, "c8")?.body.stopped, resOf(r9, "c8")?.body.interrupted], [undefined, undefined]);
  assert.deepEqual([r7.result.stopped, r7.result.silent, r7.entries.at(-1)?.kind === "Stop"], [undefined, true, false]);
  assert.deepEqual(
    [r10.result.interrupted, hasEnd(r10.entries), r10.entries.at(-1)?.kind],
    [true, false, "ToolResult"],
  );
});
