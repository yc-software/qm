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

function abortShapedError(): Error {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

function abortOnSignal(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (init?.signal?.aborted) reject(abortShapedError());
    else init?.signal?.addEventListener("abort", () => reject(abortShapedError()), { once: true });
  });
}

async function runCancel(
  id: string,
  onFetch: (url: string | URL | Request, init?: RequestInit, cancel?: AbortController) => Promise<Response>,
  setup?: (ctx: {
    cancel: AbortController;
    sink: { entries: Item[] };
    emit: AgentTurnInput["emit"];
  }) => Partial<AgentTurnInput> & { signals?: ReturnType<typeof createPostgresRunSignalStore> },
) {
  const cancel = new AbortController();
  const sink = { entries: [] as Item[] };
  let seq = 0;
  const emit: AgentTurnInput["emit"] = async (item) => {
    const stored = storedItem(item, { sessionId: id, seq: seq++, createdAt: Date.now() });
    sink.entries.push(stored);
    return stored;
  };
  const { signals, ...overrides } = setup?.({ cancel, sink, emit }) ?? {};
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }), ...(signals ? { signals } : {}) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => onFetch(url, init, cancel)) as typeof fetch;
  try {
    const result = await agent.runTurn({
      session: { id } as AgentTurnInput["session"],
      cancel: cancel.signal,
      input: "do the thing",
      systemPrompt: "BASE",
      history: [],
      tools: {} as AgentTurnInput["tools"],
      scopeLabel: personalScope("tester") as AgentTurnInput["scopeLabel"],
      orgScopeId: "org:test" as AgentTurnInput["orgScopeId"],
      emit,
      recordModelCall: () => {},
      ...overrides,
    });
    return { result, cancel, sink };
  } finally {
    globalThis.fetch = realFetch;
    if (signals) await agent.close?.();
  }
}

const formatSse = (events: Array<Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const sse = (events: Array<Record<string, unknown>>): Response =>
  new Response(formatSse(events), { status: 200, headers: { "content-type": "text/event-stream" } });

function stalledSse(
  events: Array<Record<string, unknown>>,
  signal?: AbortSignal | null,
  onStart?: () => void,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(formatSse(events)));
      signal?.addEventListener("abort", () => controller.error(abortShapedError()), { once: true });
      onStart?.();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const msgStart = {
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
};

function textReplyEvents(text: string, thinking?: string): Array<Record<string, unknown>> {
  const at = thinking ? 1 : 0;
  return [
    msgStart,
    ...(thinking
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
          { type: "content_block_stop", index: 0 },
        ]
      : []),
    { type: "content_block_start", index: at, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: at, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: at },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

function toolUseEvents(
  calls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [
    { id: "read-memory", name: "memory", input: { action: "read" } },
  ],
  prefixText?: string,
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = prefixText
    ? [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prefixText } },
        { type: "content_block_stop", index: 0 },
      ]
    : [];
  calls.forEach((call, i) => {
    const index = i + (prefixText ? 1 : 0);
    blocks.push(
      {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
      },
      {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
      },
      { type: "content_block_stop", index },
    );
  });
  return [
    msgStart,
    ...blocks,
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

test("a mid-prompt cancel takes the stopped exit and persists the stopped partial", async () => {
  const { result, sink } = await runCancel("cancel-exit-stop", (_u, init, cancel) => {
    setTimeout(() => cancel!.abort(), 100);
    return abortOnSignal(init);
  });
  assert.equal(result.stopped, true, "the cancelled turn reports itself stopped");
  assert.equal(result.reply, "");
  assert.equal(
    sink.entries.filter(isAgentReply).length,
    0,
    "no placeholder assistant reply is recorded when the model wrote nothing",
  );
  assert.equal(sink.entries.at(-1)?.kind, "Stop");
  assert.deepEqual(sink.entries.at(-1)?.body, { reason: "because the run was cancelled", cancelled: true });
});

test("a cancel that lands before the model request starts still stops the turn", { timeout: 10_000 }, async () => {
  const { result } = await runCancel(
    "cancel-before-request",
    (_u, init) => abortOnSignal(init),
    ({ cancel }) => {
      cancel.abort();
      return {};
    },
  );
  assert.equal(result.stopped, true);
  assert.equal(result.reply, "");
});

test("a user Stop before the model writes anything records only the Stop and replies with nothing", async () => {
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const { result, sink } = await runCancel(
    "user-stop-silent",
    (_u, init) => {
      void signals.send("user-stop-silent", { kind: "abort", reason: "by user" });
      return abortOnSignal(init);
    },
    () => ({ signals, runId: "user-stop-silent" }),
  );
  assert.equal(result.stopped, true);
  assert.equal(result.stoppedByUser, true);
  assert.equal(result.reply, "");
  assert.deepEqual(
    sink.entries.filter((entry) => entry.kind !== "UserMessage").map((entry) => [entry.kind, entry.body]),
    [["Stop", { reason: "by user" }]],
  );
});

test("a user Stop racing worker shutdown keeps stoppedByUser and records Stop", async () => {
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const shutdown = new AbortController();
  const { result, sink } = await runCancel(
    "user-stop-racing-shutdown",
    (_u, init) => {
      void signals.send("user-stop-racing-shutdown", { kind: "abort", reason: "by user" });
      return abortOnSignal(init);
    },
    ({ cancel }) => ({
      signals,
      runId: "user-stop-racing-shutdown",
      shutdown: shutdown.signal,
      recordLlmRequest: () => {
        shutdown.abort();
        cancel.abort();
      },
    }),
  );
  assert.equal(result.stopped, true);
  assert.equal(result.stoppedByUser, true);
  assert.deepEqual(
    sink.entries.filter((entry) => entry.kind !== "UserMessage").map((entry) => [entry.kind, entry.body]),
    [["Stop", { reason: "by user" }]],
  );
});

test("a genuine provider error racing a cancel still fails the turn instead of completing it as stopped", async () => {
  let aborted = false;
  let hasStop = false;
  await assert.rejects(
    runCancel(
      "cancel-exit-error",
      async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "boom" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ({ cancel, sink }) => ({
        recordLlmRequest: async () => {
          cancel.abort();
          aborted = cancel.signal.aborted;
          hasStop = sink.entries.some((entry) => entry.kind === "Stop");
        },
      }),
    ),
    /boom|400|invalid_request_error/,
    "the unrelated failure surfaces as a turn error, not a stopped completion",
  );
  assert.equal(aborted, true, "the cancel landed before the turn chose its exit");
  assert.equal(hasStop, false, "a turn that genuinely failed is not recorded as stopped");
});

test("a cancel landing after the turn completed takes the normal exit, not the stopped hijack", async () => {
  const { result, sink } = await runCancel(
    "cancel-after-complete",
    async () => sse(textReplyEvents("the finished answer")),
    ({ cancel }) => ({ recordLlmRequest: () => cancel.abort() }),
  );
  assert.equal(result.stopped, undefined, "a completed turn is never rewritten into a stopped one");
  assert.equal(result.reply, "the finished answer");
  assert.ok(!sink.entries.some((entry) => entry.kind === "Stop"), "a completed turn is not recorded as stopped");
});

test("Pi preserves the session's active goal when the worker cancels", async () => {
  const goal = createGoalRecord({ objective: "resume after restart", floor: { minMs: 32_400_000 }, capTokens: 50_000 });
  goal.tokensUsed = 1234;
  const saved: GoalRecord[] = [];
  const { result, sink } = await runCancel(
    "cancel-rehydrated-goal",
    async (_u, _i, cancel) => {
      cancel!.abort();
      throw abortShapedError();
    },
    () => ({ goal: structuredClone(goal), saveGoal: async (record) => void saved.push(structuredClone(record)) }),
  );
  assert.equal(result.stopped, true);
  assert.ok(
    sink.entries.every((entry) => entry.kind === "UserMessage" || entry.kind === "Stop"),
    "no goal snapshot entries",
  );
  const { activeMs, ...persisted } = saved.at(-1)!;
  assert.deepEqual(persisted, goal);
  assert.ok(activeMs! >= 0 && activeMs! < 60_000, "the cancelled turn banks only its own running time");
});

for (const shutdown of [false, true]) {
  test(`a cancel mid-tool ${shutdown ? "from shutdown leaves the turn open for resume" : "without shutdown records the stop marker"}`, async () => {
    const shutdownSignal = new AbortController();
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-mid-tool",
      (_u, init) => (++calls === 1 ? Promise.resolve(sse(toolUseEvents())) : abortOnSignal(init)),
      ({ cancel }) => ({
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
      }),
    );
    assert.equal(result.stopped, true);
    const entries = sink.entries.map((entry) => (entry.kind === "UserMessage" ? { ...entry, turnId: RUN_ID } : entry));
    assert.deepEqual(entries.map((entry) => entry.kind).slice(0, 3), ["UserMessage", "ToolCall", "ToolResult"]);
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
  });
}

test("reasoning streams before its thinking entry is persisted, and a cancel mid-reasoning persists it under the streamed id", async () => {
  const streamed: Array<{ step: string; index: number; chunk: string; persistedSoFar: number }> = [];
  const { result, sink } = await runCancel(
    "reasoning-stream",
    async (_u, init) =>
      stalledSse(
        [
          msgStart,
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "**Checking** the " } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "cache" } },
        ],
        init?.signal,
      ),
    ({ cancel, sink }) => ({
      onReasoningDelta: (step, index, chunk) => {
        streamed.push({
          step,
          index,
          chunk,
          persistedSoFar: sink.entries.filter((e) => e.kind === "Reasoning").length,
        });
        if (chunk === "cache") cancel.abort();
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
  assert.equal(persisted[0]!.text, "**Checking** the cache");
  assert.deepEqual(
    new Set(streamed.map((s) => `${s.step}:${s.index}`)),
    new Set([`${String(stepMessage(persisted[0]!)?.id)}:${persisted[0]!.step}`]),
  );
});

test("a cancel after the model has written some text records the partial as stopped by the run's cancel", async () => {
  const head = textReplyEvents("the first half of an answer").slice(0, 3);
  const { result, sink } = await runCancel("cancel-exit-partial", async (_u, init, cancel) =>
    stalledSse(head, init?.signal, () => setTimeout(() => cancel!.abort(), 100)),
  );
  assert.equal(result.stopped, true);
  const partial = sink.entries.find(isAgentReply);
  assert.equal(partial?.text, "the first half of an answer");
  assert.equal(partial?.body.stopped, true);
  assert.equal(partial?.body.cancelled, true, "the partial records that the run's cancel stopped it");
});

test("a cancel interrupting a pending reprompt after a stop round still exits stopped", async (t) => {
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
    assert.equal(result.stopped, true);
    assert.equal(result.reply, "");
    assert.equal(sink.entries.filter(isAgentReply).length, 0);
    assert.ok(sink.entries.some((e) => e.body.retracted === "em dash"));
    assert.equal(sink.entries.at(-1)?.kind, "Stop");
  });

  await t.test("active goal cancelled between rounds", async () => {
    const goalShutdown = new AbortController();
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-goal-between-rounds",
      async () => (++calls, sse(textReplyEvents("Checked service A."))),
      ({ cancel }) => ({
        shutdown: goalShutdown.signal,
        goal: createGoalRecord({ objective: "finish the audit" }),
        goalInbox: {
          receive: async () => {
            goalShutdown.abort();
            cancel.abort();
            return [];
          },
          acknowledge: async () => {},
        },
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(calls, 1);
    assert.ok(!sink.entries.some((e) => isAgentReply(e) || e.kind === "Stop"));
  });

  await t.test("empty-ending reprompt cancelled before second round", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-empty-reprompt",
      async () => (++calls, sse(textReplyEvents("", "checking"))),
      ({ cancel, emit }) => ({
        emit: async (item) => {
          const saved = await emit(item);
          if (item.kind === "Reasoning") cancel.abort();
          return saved;
        },
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(result.reply, "");
    assert.equal(calls, 1);
    assert.equal(sink.entries.filter(isAgentReply).length, 0);
    assert.equal(sink.entries.at(-1)?.kind, "Stop");
  });

  await t.test("reply-check interrupted by shutdown", async () => {
    const checkShutdown = new AbortController();
    const { result, sink } = await runCancel(
      "cancel-during-check-reply",
      async () => sse(textReplyEvents("Draft — with em dash")),
      ({ cancel }) => ({
        shutdown: checkShutdown.signal,
        checkReply: async () => {
          checkShutdown.abort();
          cancel.abort();
          return { action: "retry", reason: "em dash", message: "Rewrite." };
        },
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(result.reply, "");
    assert.ok(!sink.entries.some((e) => isAgentReply(e) || e.kind === "Stop"));
  });
});

test("a cancel stopping a toolUse runtime handoff or barrier exits stopped, while silent completion stands", async (t) => {
  await t.test("runtime handoff cancelled before return", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-runtime-handoff",
      async () => (
        ++calls,
        sse(
          toolUseEvents(
            [{ id: "compact-1", name: "context", input: { action: "compact", mode: "recent" } }],
            "Compacting.",
          ),
        )
      ),
      ({ cancel, emit }) => ({
        readOnly: false,
        emit: async (item) => {
          if (item.kind === "ToolResult") cancel.abort();
          return emit(item);
        },
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(result.runtimeHandoff, undefined);
    assert.equal(result.reply, "");
    assert.equal(calls, 1);
    assert.equal(sink.entries.filter(isAgentReply).length, 0);
    assert.equal(sink.entries.at(-1)?.kind, "Stop");
  });

  await t.test("runtime barrier cancelled before execution", async () => {
    let calls = 0;
    const { result, sink } = await runCancel(
      "cancel-runtime-barrier",
      async () => (
        ++calls,
        sse(
          toolUseEvents([
            { id: "exec-1", name: "execute", input: { command: "deploy", purpose: "test" } },
            { id: "compact-2", name: "context", input: { action: "compact", mode: "recent" } },
          ]),
        )
      ),
      ({ cancel }) => ({
        readOnly: false,
        tools: {
          execute: async () => {
            cancel.abort();
            throw new NeedsApproval("deploy", "needs approval");
          },
        } as unknown as AgentTurnInput["tools"],
      }),
    );
    assert.equal(result.stopped, true);
    assert.equal(result.runtimeHandoff, undefined);
    assert.equal(result.reply, "");
    assert.equal(calls, 1);
    assert.ok(
      sink.entries.some((e) => e.kind === "ToolResult" && e.text === "Runtime change cancelled before execution."),
    );
    assert.equal(sink.entries.at(-1)?.kind, "Stop");
  });

  await t.test("finish_silently completion followed by late cancel stays silent", async () => {
    const { result, sink } = await runCancel(
      "cancel-after-silent",
      async () => sse(toolUseEvents([{ id: "silent-1", name: "finish_silently", input: { reason: "nothing new" } }])),
      ({ cancel }) => ({ replyOptional: true, recordLlmRequest: () => cancel.abort() }),
    );
    assert.equal(result.stopped, undefined);
    assert.equal(result.silent, true);
    assert.ok(!sink.entries.some((e) => e.kind === "Stop"));
  });
});
