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
    assert.deepEqual(finalEntry?.body, { reason: "because the run was cancelled", cancelled: true });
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

async function runCancel(
  id: string,
  onFetch: (init?: RequestInit) => Promise<Response>,
  setup: (ctx: {
    cancel: AbortController;
    emit: AgentTurnInput["emit"];
  }) => Partial<AgentTurnInput> & { signals?: ReturnType<typeof createPostgresRunSignalStore> },
) {
  const cancel = new AbortController();
  const sink = { entries: [] as Item[] };
  const base = cancelTurn(id, cancel.signal, sink);
  const { signals, ...overrides } = setup({ cancel, emit: base.emit });
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }), ...(signals ? { signals } : {}) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_u: string | URL | Request, init?: RequestInit) => onFetch(init)) as typeof fetch;
  try {
    return { result: await agent.runTurn({ ...base, ...overrides }), sink };
  } finally {
    globalThis.fetch = realFetch;
    if (signals) await agent.close?.();
  }
}

function sseBlocks(
  blocks: Array<[Record<string, unknown>, Record<string, unknown>]>,
  stopReason = "tool_use",
): Response {
  const head = textReplyEvents("");
  const body = blocks.flatMap(([content_block, delta], index) => [
    { type: "content_block_start", index, content_block },
    { type: "content_block_delta", index, delta },
    { type: "content_block_stop", index },
  ]);
  return sse([
    head[0]!,
    ...body,
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } },
    head.at(-1)!,
  ]);
}

const toolBlock = (
  id: string,
  name: string,
  input: Record<string, unknown>,
): [Record<string, unknown>, Record<string, unknown>] => [
  { type: "tool_use", id, name, input: {} },
  { type: "input_json_delta", partial_json: JSON.stringify(input) },
];

test("a user Stop racing worker shutdown keeps stoppedByUser and records Stop", async () => {
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const shutdown = new AbortController();
  const { result, sink } = await runCancel(
    "user-stop-racing-shutdown",
    (init) => {
      void signals.send("user-stop-racing-shutdown", { kind: "abort", reason: "by user" });
      return new Promise((_r, reject) =>
        init?.signal?.aborted
          ? reject(abortShapedError())
          : init?.signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true }),
      );
    },
    ({ cancel }) => ({
      signals,
      runId: "user-stop-racing-shutdown",
      shutdown: shutdown.signal,
      recordLlmRequest: () => (shutdown.abort(), cancel.abort()),
    }),
  );
  assert.deepEqual([result.stopped, result.stoppedByUser], [true, true]);
  assert.deepEqual(
    sink.entries.filter((e) => e.kind !== "UserMessage").map((e) => [e.kind, e.body]),
    [["Stop", { reason: "by user" }]],
  );
});

test("a cancel interrupting reprompts, goals, or runtime barriers exits stopped, while silent completion stands", async (t) => {
  await t.test("reply-check reprompt AbortError", async () => {
    let blocks = 0;
    const { result, sink } = await runCancel(
      "cancel-reprompt-abort",
      async () => sse(textReplyEvents("Draft — with em dash")),
      ({ cancel }) => ({
        checkReply: async () => ({ action: "retry", reason: "em dash", message: "Rewrite." }),
        onTextBlockStart: () => {
          if (++blocks === 2) {
            cancel.abort();
            throw abortShapedError();
          }
        },
      }),
    );
    assert.deepEqual([result.stopped, result.reply, sink.entries.filter(isAgentReply).length], [true, "", 0]);
    assert.ok(sink.entries.some((e) => e.body.retracted === "em dash") && sink.entries.at(-1)?.kind === "Stop");
  });

  await t.test("active goal cancelled between rounds", async () => {
    const shutdown = new AbortController();
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-goal-between-rounds",
      async () => (++calls, sse(textReplyEvents("Checked service A."))),
      ({ cancel }) => ({
        shutdown: shutdown.signal,
        goal: createGoalRecord({ objective: "finish the audit" }),
        goalInbox: { receive: async () => (shutdown.abort(), cancel.abort(), []), acknowledge: async () => {} },
      }),
    );
    assert.deepEqual(
      [result.stopped, calls, sink.entries.some((e) => isAgentReply(e) || e.kind === "Stop")],
      [true, 1, false],
    );
  });

  await t.test("empty-ending reprompt cancelled before second round", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-empty-reprompt",
      async () => (
        ++calls,
        sseBlocks(
          [
            [
              { type: "thinking", thinking: "" },
              { type: "thinking_delta", thinking: "checking" },
            ],
          ],
          "end_turn",
        )
      ),
      ({ cancel, emit }) => ({
        emit: async (item) => {
          const saved = await emit(item);
          if (item.kind === "Reasoning") cancel.abort();
          return saved;
        },
      }),
    );
    assert.deepEqual([result.stopped, result.reply, calls, sink.entries.at(-1)?.kind], [true, "", 1, "Stop"]);
  });

  await t.test("reply-check interrupted by shutdown", async () => {
    const shutdown = new AbortController();
    const { result, sink } = await runCancel(
      "cancel-during-check-reply",
      async () => sse(textReplyEvents("Draft — with em dash")),
      ({ cancel }) => ({
        shutdown: shutdown.signal,
        checkReply: async () => (
          shutdown.abort(),
          cancel.abort(),
          { action: "retry", reason: "em dash", message: "Rewrite." }
        ),
      }),
    );
    assert.deepEqual(
      [result.stopped, result.reply, sink.entries.some((e) => isAgentReply(e) || e.kind === "Stop")],
      [true, "", false],
    );
  });

  await t.test("runtime handoff cancelled before return", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-runtime-handoff",
      async () => (
        ++calls,
        sseBlocks([
          [
            { type: "text", text: "" },
            { type: "text_delta", text: "Compacting." },
          ],
          toolBlock("compact-1", "context", { action: "compact", mode: "recent" }),
        ])
      ),
      ({ cancel, emit }) => ({
        readOnly: false,
        emit: async (item) => {
          if (item.kind === "ToolResult") cancel.abort();
          return emit(item);
        },
      }),
    );
    assert.deepEqual(
      [result.stopped, result.runtimeHandoff, result.reply, calls, sink.entries.at(-1)?.kind],
      [true, undefined, "", 1, "Stop"],
    );
  });

  await t.test("runtime barrier cancelled before execution", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-runtime-barrier",
      async () => (
        ++calls,
        sseBlocks([
          toolBlock("exec-1", "execute", { command: "deploy", purpose: "test" }),
          toolBlock("compact-2", "context", { action: "compact", mode: "recent" }),
        ])
      ),
      ({ cancel }) => ({
        readOnly: false,
        tools: {
          execute: async () => (cancel.abort(), Promise.reject(new NeedsApproval("deploy", "needs approval"))),
        } as unknown as AgentTurnInput["tools"],
      }),
    );
    assert.deepEqual(
      [result.stopped, result.runtimeHandoff, result.reply, calls, sink.entries.at(-1)?.kind],
      [true, undefined, "", 1, "Stop"],
    );
    assert.ok(
      sink.entries.some((e) => e.kind === "ToolResult" && e.text === "Runtime change cancelled before execution."),
    );
  });

  await t.test("finish_silently completion followed by late cancel stays silent", async () => {
    const { result, sink } = await runCancel(
      "cancel-after-silent",
      async () => sseBlocks([toolBlock("silent-1", "finish_silently", { reason: "nothing new" })]),
      ({ cancel }) => ({ replyOptional: true, recordLlmRequest: () => cancel.abort() }),
    );
    assert.deepEqual(
      [result.stopped, result.silent, sink.entries.some((e) => e.kind === "Stop")],
      [undefined, true, false],
    );
  });
});
