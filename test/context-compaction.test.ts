import { testTenant } from "./support/test-tenant.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { type OrchestratorInput } from "../src/core/orchestrator.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import {
  COMPACT_HARD_FRACTION,
  COMPACT_SOFT_FRACTION,
  MAX_COMPACT_SUMMARY_CHARS,
  validateCompactSummary,
  deterministicCompactSummary,
  estimateHistoryTokens,
  forModelContext,
  overBudgetFraction,
  planCompaction,
  compactedSinceLastTurn,
} from "../src/agent/context-compaction.ts";
import { countTokens } from "../src/util/tokens.ts";
import type { Agent, CompactInput } from "../src/agent/agent.ts";
import type { SessionStore } from "../src/sessions/session-store.ts";
import type { RunStore } from "../src/runs/run-store.ts";
import { contextSummary } from "../src/sessions/session-store.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { type Item, type NewItem, storedItem } from "../src/sessions/items.ts";
import { actor, conv, buildOrchestrator, user, seed, turn } from "./support/context-compaction.ts";

const tokensOf = (...texts: string[]): number => texts.reduce((n, t) => n + countTokens(t), 0);

const msgTexts = (n: number): string[] => Array.from({ length: n }, (_, i) => `msg ${i}`);

const KEEP_RECENT_TOKEN_FRACTION = 0.6;

const budgetBetweenSoftAndHard = (historyTokens: number): number =>
  Math.round(historyTokens / ((COMPACT_SOFT_FRACTION + COMPACT_HARD_FRACTION) / 2));

const budgetKeepingOnlyNewest = (...newestTwoTexts: string[]): number => tokensOf(...newestTwoTexts);

const budgetWhoseKeepWindowFits = (keepTokens: number): number => Math.ceil(keepTokens / KEEP_RECENT_TOKEN_FRACTION);

function spyAgent(opts: { withSummarizer?: boolean } = {}) {
  const base = createMockAgent();
  const compactCalls: CompactInput[] = [];
  const agent: Agent = { ...base };
  if (opts.withSummarizer === false) {
    delete agent.compactHistory;
  } else {
    agent.compactHistory = async (input: CompactInput) => {
      compactCalls.push(input);
      return base.compactHistory!(input);
    };
  }
  return { agent, compactCalls };
}

function busyThreadProbe() {
  const busyThreads = new Set<string>();
  const runs = {
    inFlightForThread: async (threadRef: string) =>
      busyThreads.has(threadRef) ? [{ id: "another-run", status: "running" }] : [],
  } as unknown as RunStore;
  return { runs, busyThreads };
}

const spineTurn = (text: string): OrchestratorInput => ({
  surface: "test",
  actor,
  conversation: conv,
  origin: { kind: "direct" },
  text,
  surfaceTools: true,
});

async function summaryEntries(sessions: SessionStore, sessionId: string): Promise<Item[]> {
  return (await sessions.getItems(sessionId)).filter((e) => e.kind === "ContextCompaction");
}

async function waitForSummary(sessions: SessionStore, sessionId: string, deadlineMs = 3_000): Promise<Item[]> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const found = await summaryEntries(sessions, sessionId);
    if (found.length || Date.now() > deadline) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("overflow over the injected token budget summarizes: compactHistory runs over the oldest entries, a summary is appended, the rebuilt context is bounded", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, budgetKeepingOnlyNewest("msg 4", "msg 5"));

  const sid = await seed(
    sessions,
    msgTexts(6).map((text) => user(text)),
  );

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  assert.ok(compactCalls.length >= 1, "compactHistory should be called on overflow");
  const summarized = compactCalls[0]!.history;
  assert.deepEqual(
    summarized.map((e) => e.seq),
    [0, 1, 2, 3, 4],
    "should summarize the oldest entries past the keep-recent budget",
  );

  const summaries = await summaryEntries(sessions, sid);
  assert.equal(summaries[0]!.throughSeq, 4, "summary throughSeq must advance to seq 4");

  assert.equal(res.reply, "history:2", "rebuilt context is [summary, keep-recent…]");
});

test("token overflow triggers compaction with only a few huge entries", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, 50);

  const big = "many different tokens here ".repeat(25);
  const sid = await seed(
    sessions,
    Array.from({ length: 4 }, (_, i) => user(`${big} ${i}`)),
  );

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  assert.ok(compactCalls.length >= 1, "token overflow must trigger compaction despite the low entry count");
  const summaries = await summaryEntries(sessions, sid);
  assert.ok(summaries.length >= 1, "a summary entry is written");
  assert.ok(
    compactCalls[0]!.history.length >= 1 && compactCalls[0]!.history.length < 4,
    "the oldest entries (not all, not none) are summarized; the newest turn stays verbatim",
  );
});

test("a prior summary that still fits is reused, not regenerated", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, 1_000_000);

  const sid = await seed(sessions, [
    user("old 0"),
    user("old 1"),
    user("old 2"),
    user("old 3"),
    { kind: "ContextCompaction", throughSeq: 3, text: "prior summary" },
    user("new 5"),
  ]);

  const before = await summaryEntries(sessions, sid);
  assert.equal(before.length, 1, "fixture seeds exactly one summary");

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  assert.ok(
    compactCalls.every((c) => c.history.some((e) => e.seq >= 6)),
    "an already-fitting summary must be reused on the hot path, not regenerated",
  );

  assert.equal(res.reply, "history:2", "reuse returns [summary, recent raw…]");
});

test("with no agent summarizer, overflow falls back to a plain slice — no summary entry written", async () => {
  const { agent, compactCalls } = spyAgent({ withSummarizer: false });
  assert.equal(agent.compactHistory, undefined, "fixture: summarizer is absent");
  const { orch, sessions } = buildOrchestrator(agent, tokensOf("msg 2", "msg 3", "msg 4", "msg 5"));

  const sid = await seed(
    sessions,
    msgTexts(6).map((text) => user(text)),
  );

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  assert.equal(compactCalls.length, 0, "no summarizer → compactHistory never called");
  const summaries = await summaryEntries(sessions, sid);
  assert.equal(summaries.length, 0, "fallback must NOT write a summary entry");
  assert.equal(res.reply, "history:4", "fallback returns the newest entries that fit the token budget");
});

test("a tool_call at the summarize/keep boundary whose result is KEPT is not summarized as interrupted", async () => {
  const { agent, compactCalls } = spyAgent();
  const call: NewItem = { kind: "ToolCall", callId: "c1", tool: "execute", body: { command: "bash refresh.sh" } };
  const result: NewItem = { kind: "ToolResult", callId: "c1", tool: "execute", text: "wrote inv=89", isError: false };
  const { orch, sessions } = buildOrchestrator(agent, estimateHistoryTokens([mkItem(4, call), mkItem(5, result)]));

  const sid = await seed(sessions, [user("msg 0"), user("msg 1"), user("msg 2"), user("msg 3"), call, result]);

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  assert.ok(compactCalls.length >= 1, "overflow should still trigger the inline compaction");
  assert.deepEqual(
    compactCalls[0]!.history.map((e) => e.seq),
    [0, 1, 2, 3],
    "the boundary tool_call (seq 4) must be held back with its kept result, not summarized",
  );
  const summaries = await summaryEntries(sessions, sid);
  assert.doesNotMatch(summaries[0]!.text!, /interrupted/, "no false interrupted marker");
});

test("a genuinely interrupted tool_call (no result anywhere) IS marked interrupted in the summary", async () => {
  const { agent } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, budgetKeepingOnlyNewest("msg 4", "msg 5"));

  const sid = await seed(sessions, [
    { kind: "ToolCall", callId: "c1", tool: "execute", body: { command: "bash refresh.sh" } },
    user("(system note: the platform restarted mid-turn...)"),
    user("msg 2"),
    user("msg 3"),
    user("msg 4"),
    user("msg 5"),
  ]);

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");

  const summaries = await summaryEntries(sessions, sid);
  assert.ok(summaries.length >= 1);
  assert.match(summaries[0]!.text!, /interrupted/, "interrupted call must be flagged, not invented");
});

const mkItem = (seq: number, item: NewItem = { kind: "UserMessage", text: `msg ${seq}` }): Item =>
  storedItem(item, { sessionId: "s", seq, createdAt: seq });

test("overBudgetFraction: soft < hard — the gap where a background pass runs but a turn need not block", () => {
  const history = Array.from({ length: 10 }, (_, i) => mkItem(i));
  const budget = budgetBetweenSoftAndHard(estimateHistoryTokens(history));
  assert.equal(overBudgetFraction(history, budget, COMPACT_SOFT_FRACTION), true, "past soft ⇒ background pass fires");
  assert.equal(overBudgetFraction(history, budget, COMPACT_HARD_FRACTION), false, "under hard ⇒ turn need not block");
  assert.ok(COMPACT_SOFT_FRACTION < COMPACT_HARD_FRACTION, "soft must be below hard");
});

test("entry count alone never triggers compaction: hundreds of tiny entries under the token budget stay uncompacted", () => {
  const history = Array.from({ length: 500 }, (_, i) => mkItem(i, { kind: "UserMessage", text: `tiny ${i}` }));
  const budget = estimateHistoryTokens(history) * 4;
  assert.equal(overBudgetFraction(history, budget, COMPACT_SOFT_FRACTION), false);
  assert.equal(planCompaction(history, budget, 0.6), null);
});

test("overBudgetFraction trips on the token budget (a few huge entries)", () => {
  const big = "many different tokens here ".repeat(250);
  const history = Array.from({ length: 3 }, (_, i) => mkItem(i, { kind: "UserMessage", text: big }));
  assert.equal(overBudgetFraction(history, 2_000, COMPACT_HARD_FRACTION), true);
});

test("planCompaction summarizes ONLY the evicted (oldest overflow) chunk, not the whole transcript", () => {
  const history = Array.from({ length: 8 }, (_, i) => mkItem(i));
  const plan = planCompaction(history, budgetWhoseKeepWindowFits(estimateHistoryTokens(history.slice(5))), 0.6)!;
  assert.ok(plan, "over budget ⇒ a plan");
  assert.deepEqual(
    plan.toSummarize.map((e) => e.seq),
    [0, 1, 2, 3, 4],
    "only the evicted chunk is summarized",
  );
  assert.deepEqual(
    plan.kept.map((e) => e.seq),
    [5, 6, 7],
    "the newest turns stay verbatim (re-pullable detail lost only from the old chunk)",
  );
  assert.equal(plan.reuse, undefined, "no prior summary to reuse");
});

test("planCompaction chains a prior summary into the batch instead of accumulating summaries", () => {
  const history = [
    mkItem(0, { kind: "ContextCompaction", throughSeq: -1, text: "prior" }),
    ...Array.from({ length: 6 }, (_, i) => mkItem(i + 1)),
  ];
  const plan = planCompaction(history, budgetWhoseKeepWindowFits(estimateHistoryTokens(history.slice(-3))), 0.6)!;
  assert.ok(
    plan.toSummarize.some((e) => contextSummary(e)),
    "the prior summary is folded into the new batch",
  );
});

test("compactedSinceLastTurn holds from a new summary until the next turn's message", () => {
  const summary = (seq: number) => mkItem(seq, { kind: "ContextCompaction", throughSeq: 1, text: "prior" });
  const agent = (seq: number) => mkItem(seq, { kind: "AgentMessage", text: `reply ${seq}` });
  assert.equal(compactedSinceLastTurn([mkItem(0), agent(1)]), false, "no summary, no compaction");
  assert.equal(compactedSinceLastTurn([mkItem(2), agent(3), summary(4)]), true, "summary after the last turn");
  assert.equal(compactedSinceLastTurn([summary(4), mkItem(5), agent(6)]), false, "a turn has run since");
  assert.equal(
    compactedSinceLastTurn([summary(4), mkItem(5, { kind: "UserMessage", text: "aside", body: { overheard: true } })]),
    true,
    "an overheard message is not a turn",
  );
  assert.equal(
    compactedSinceLastTurn([mkItem(2), summary(4), mkItem(5, { kind: "SteeringMessage", text: "also check X" })]),
    true,
    "a steering message mid-turn is not a new turn",
  );
});

test("planCompaction returns null when nothing needs to move (a still-fitting prior summary is reused)", () => {
  const history = [mkItem(0, { kind: "ContextCompaction", throughSeq: 2, text: "prior" }), mkItem(3), mkItem(4)];
  const plan = planCompaction(history, 1_000_000, 0.6)!;
  assert.equal(plan.toSummarize.length, 0, "nothing to summarize");
  assert.equal(plan.reuse?.seq, 0, "the fitting prior summary is reused");
});

test("planCompaction never splits a tool_call from its kept tool_result (no fabricated interruption)", () => {
  const history = [
    mkItem(0),
    mkItem(1),
    mkItem(2, { kind: "ToolCall", callId: "c1", tool: "execute" }),
    mkItem(3, { kind: "ToolResult", callId: "c1", tool: "execute", text: "ok" }),
    mkItem(4),
    mkItem(5),
  ];
  const plan = planCompaction(history, budgetWhoseKeepWindowFits(estimateHistoryTokens(history.slice(3))), 0.6)!;
  const seqs = (xs: Item[]) => xs.map((e) => e.seq);
  assert.deepEqual(
    [seqs(plan.toSummarize), seqs(plan.kept)],
    [
      [0, 1],
      [2, 3, 4, 5],
    ],
  );
  const parallel = [
    ...history.slice(0, 3),
    mkItem(3, { kind: "ToolCall", callId: "c2", tool: "execute" }),
    mkItem(4, { kind: "ToolResult", callId: "c1", tool: "execute", text: "ok1" }),
    mkItem(5, { kind: "ToolResult", callId: "c2", tool: "execute", text: "ok2" }),
    mkItem(6),
  ];
  const p = planCompaction(parallel, budgetWhoseKeepWindowFits(estimateHistoryTokens(parallel.slice(5))), 0.6)!;
  assert.deepEqual(
    [seqs(p.toSummarize), seqs(p.kept)],
    [
      [0, 1],
      [2, 3, 4, 5, 6],
    ],
  );
});

for (const [kind, mkTurn] of [
  ["spine", spineTurn],
  ["DM", turn],
] as const) {
  test(`a ${kind} turn between soft and hard does NOT block on compaction; the background pass sheds it`, async () => {
    const { agent, compactCalls } = spyAgent();
    const { orch, sessions } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...msgTexts(8))));
    const sid = await seed(
      sessions,
      msgTexts(8).map((text) => user(text)),
    );

    const res = await orch.handleTurn(mkTurn("!histcount"));
    assert.equal(res.status, "ok");
    assert.equal(res.reply, "history:8", "under the hard limit the turn runs on raw history, unblocked");

    const summaries = await waitForSummary(sessions, sid);
    assert.equal(summaries.length, 1, "the background pass compacts off the hot path");
    assert.equal(compactCalls.length, 1, "exactly one (background) compaction, none inline");
  });
}

test("a model-overridden session's background pass sizes against the override's budget, not the scope default", async () => {
  const { agent, compactCalls } = spyAgent();
  const OVERRIDE = "tiny-context-model";
  const overrideBudget = budgetBetweenSoftAndHard(tokensOf(...msgTexts(8)));
  agent.contextTokenBudget = (model?: string) => (model === OVERRIDE ? overrideBudget : 1_000_000);
  const { orch, sessions } = buildOrchestrator(agent);
  const sid = await seed(
    sessions,
    msgTexts(8).map((text) => user(text)),
  );

  const res = await orch.handleTurn({ ...turn("!histcount"), model: OVERRIDE });
  assert.equal(res.status, "ok");
  assert.equal(res.reply, "history:8", "between soft and hard for the override ⇒ the turn itself is unblocked");

  const summaries = await waitForSummary(sessions, sid);
  assert.equal(
    summaries.length,
    1,
    "the background pass judges fullness by the override model's budget — under the scope default it would never fire",
  );
  assert.equal(compactCalls.length, 1, "exactly one background compaction against the override's budget");
  assert.equal(compactCalls[0]!.runtime?.modelId, OVERRIDE, "and summarizes on the session's own model");
});

for (const [label, budget] of [
  ["the model budget", (_model?: string, cap?: number) => cap ?? 1_000_000],
  ["the no-window fallback", () => undefined],
] as const) {
  test(`the org history budget caps ${label}, so background compaction fires at the lower size`, async () => {
    const { agent, compactCalls } = spyAgent();
    agent.contextTokenBudget = budget;
    const { orch, sessions, config } = buildOrchestrator(agent);
    await config.setHistoryBudgetTokens(budgetBetweenSoftAndHard(tokensOf(...msgTexts(8))));
    const sid = await seed(
      sessions,
      msgTexts(8).map((text) => user(text)),
    );

    const res = await orch.handleTurn(turn("!histcount"));
    assert.equal(res.status, "ok");
    assert.equal(res.reply, "history:8");
    assert.equal((await waitForSummary(sessions, sid)).length, 1);
    assert.equal(compactCalls.length, 1);
  });
}

test("a rapid follow-up that outran the background pass AND is over the HARD limit blocks and compacts inline", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, Math.floor(tokensOf(...msgTexts(8)) * COMPACT_HARD_FRACTION));
  await seed(
    sessions,
    msgTexts(8).map((text) => user(text)),
  );

  const res = await orch.handleTurn(spineTurn("!histcount"));
  assert.equal(res.status, "ok");
  assert.ok(compactCalls.length >= 1, "over the hard limit ⇒ inline (blocking) compaction ran");
  assert.notEqual(res.reply, "history:8", "the turn did NOT see the full raw history — it was compacted first");
});

test("a session UNDER the soft threshold triggers no compaction at all (background pass is a no-op)", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, 1_000_000);
  await seed(
    sessions,
    Array.from({ length: 3 }, (_, i) => user(`msg ${i}`)),
  );

  const res = await orch.handleTurn(spineTurn("!histcount"));
  assert.equal(res.reply, "history:3", "under soft ⇒ the turn runs on raw history, no inline compaction");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(compactCalls.length, 0, "nothing over soft ⇒ no compaction, foreground or background");
});

test("a DM follow-up after the background pass reuses the summary — no blocking summarizer call on its hot path", async () => {
  const { agent, compactCalls } = spyAgent();
  agent.compactHistory = async (input: CompactInput) => {
    compactCalls.push(input);
    return "tiny recap";
  };
  const messages = msgTexts(8).map((text) => `${text} ${"history ".repeat(1000)}`);
  const { orch, sessions } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...messages)));
  const sid = await seed(
    sessions,
    messages.map((text) => user(text)),
  );

  await orch.handleTurn(turn("!histcount"));
  assert.equal((await waitForSummary(sessions, sid)).length, 1, "the background pass ran after the first DM turn");
  assert.equal(compactCalls.length, 1);

  const expectedHistory = forModelContext(await sessions.getItems(sid));
  assert.ok(expectedHistory.some((entry) => contextSummary(entry)));
  assert.ok(expectedHistory.some((item) => item.kind === "UserMessage"));
  delete agent.compactHistory;
  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");
  assert.equal(
    res.reply,
    `history:${expectedHistory.length}`,
    "the follow-up starts on [summary, recent…] with no summarizer call",
  );
});

test("forModelContext strips thinking/text (never laundered into a durable summary)", () => {
  const items = [
    mkItem(0),
    mkItem(1, { kind: "Reasoning", text: "secret reasoning" }),
    mkItem(2, { kind: "AgentMessage", variant: "narration", text: "scaffold" }),
    mkItem(4, { kind: "AgentMessage", text: "msg 4" }),
  ];
  assert.deepEqual(
    forModelContext(items).map((e) => e.kind),
    ["UserMessage", "AgentMessage"],
  );
});

const step = (id: string, index: number, wire: object = {}) => ({
  step: index,
  body: {
    wire: { ...wire, message: { id, api: "anthropic-messages", provider: "x", model: "m", stopReason: "stop" } },
  },
});

test("replay leaves out thinking recorded before the latest summary and keeps thinking recorded after it", () => {
  const ledger: NewItem[] = [
    user("covered"),
    user("kept question"),
    { kind: "Reasoning", text: "kept thinking 1", ...step("kept-1", 0) },
    { kind: "ToolCall", tool: "execute", callId: "c1", ...step("kept-1", 1, { argumentsJson: "{}" }) },
    { kind: "ToolResult", callId: "c1", text: "ok" },
    { kind: "Reasoning", text: "kept thinking 2", ...step("kept-2", 0) },
    { kind: "AgentMessage", text: "kept reply", ...step("kept-2", 1) },
    { kind: "ContextCompaction", throughSeq: 0, text: "recap A" },
    user("later question"),
    { kind: "Reasoning", text: "later thinking", ...step("later", 0) },
    { kind: "AgentMessage", text: "later reply", ...step("later", 1) },
  ];
  const items = ledger.map((item, seq) => mkItem(seq, item));
  const blocks = (view: Item[]) =>
    reconstructMessagesFromHistory(view).flatMap((m) =>
      m.role === "assistant" ? [m.content.map((b) => (b.type === "thinking" ? `thinking:${b.thinking}` : b.type))] : [],
    );
  assert.deepEqual(blocks(forModelContext(items)), [["toolCall"], ["text"], ["thinking:later thinking", "text"]]);
  const second = [...items, mkItem(11, { kind: "ContextCompaction", throughSeq: 5, text: "recap B" })];
  assert.deepEqual(blocks(forModelContext(second)), [["text"], ["text"]]);
});

test("background compaction excludes thinking entries from the summary batch (Bugbot: history filter)", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...msgTexts(8))));
  const sid = await seed(sessions, [
    ...msgTexts(8).map((text) => user(text)),
    { kind: "Reasoning", text: "signature-less reasoning" },
  ]);

  const res = await orch.handleTurn(spineTurn("!histcount"));
  assert.equal(res.status, "ok");
  const summaries = await waitForSummary(sessions, sid);
  assert.equal(summaries.length, 1, "a background compaction ran");
  assert.equal(compactCalls.length, 1);
  assert.ok(
    compactCalls[0]!.history.every((e) => e.kind !== "Reasoning"),
    "the summarizer batch must not include the durable thinking entry",
  );
});

test("a session parked over soft with a too-large prior summary re-summarizes (Bugbot: reuse-parked)", async () => {
  const { agent, compactCalls } = spyAgent();
  const { orch, sessions } = buildOrchestrator(
    agent,
    budgetBetweenSoftAndHard(tokensOf("prior recap", ...msgTexts(8))),
  );
  await seed(sessions, [
    { kind: "ContextCompaction", throughSeq: -1, text: "prior recap" },
    ...msgTexts(8).map((text) => user(text)),
  ]);

  const res = await orch.handleTurn(spineTurn("!histcount"));
  assert.equal(res.status, "ok");
  for (let i = 0; i < 300 && compactCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(compactCalls.length, 1, "over soft with an unfitting prior summary ⇒ re-summarize, not park");
  assert.ok(
    compactCalls[0]!.history.some((e) => contextSummary(e)),
    "the prior summary is chained into the new batch",
  );
});

test("validateCompactSummary accepts a trimmed summary and rejects missing or oversized output", () => {
  assert.equal(validateCompactSummary("  a tidy summary  "), "a tidy summary");
  assert.throws(() => validateCompactSummary(undefined), /empty summary/);
  assert.throws(() => validateCompactSummary("   "), /empty summary/);
  assert.throws(() => validateCompactSummary("x".repeat(MAX_COMPACT_SUMMARY_CHARS + 1)), /character limit/);
});

test("the deterministic fallback keeps the newest entries — a late stated constraint survives the slice", () => {
  const history = [
    ...Array.from({ length: 40 }, (_, i) => mkItem(i, { kind: "UserMessage", text: `filler ${i} ${"x".repeat(400)}` })),
    mkItem(40, { kind: "UserMessage", text: "don't touch prod" }),
  ];
  const out = deterministicCompactSummary(history);
  assert.match(out, /don't touch prod/);
  assert.ok(out.length <= MAX_COMPACT_SUMMARY_CHARS);
});

test("a runaway summarizer output does not commit a compaction checkpoint", async () => {
  const { agent } = spyAgent();
  agent.compactHistory = async () => "I'll scan for new signed replies… ".repeat(2_000);
  const { orch, sessions, errors } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...msgTexts(12))));
  const sid = await seed(
    sessions,
    msgTexts(12).map((text) => user(text)),
  );

  const res = await orch.handleTurn(spineTurn("!histcount"));
  assert.equal(res.status, "ok");

  const deadline = Date.now() + 3_000;
  while (
    !(await errors.list(testTenant, { sessionId: sid })).some((error) => error.code === "background_compaction_failed")
  ) {
    assert.ok(Date.now() < deadline, "background compaction never reported failure");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await summaryEntries(sessions, sid)).length, 0);
});

function assertSummaryBoundary(history: Item[], label: string): void {
  const summaries = history.filter((e) => contextSummary(e));
  assert.ok(summaries.length <= 1, `${label}: at most one summary in the model context (got ${summaries.length})`);
  if (!summaries.length) return;
  const through = contextSummary(summaries[0]!)!.throughSeq;
  for (const e of history) {
    if (contextSummary(e)) continue;
    assert.ok(e.seq > through, `${label}: entry seq ${e.seq} is covered by the summary (throughSeq ${through})`);
  }
}

function captureAgent(agent: Agent) {
  const seen: Item[][] = [];
  const wrapped: Agent = {
    ...agent,
    runTurn: (input) => {
      seen.push(input.history);
      return agent.runTurn(input);
    },
  };
  return { wrapped, seen };
}

const stackedLog = (): NewItem[] => [
  ...Array.from({ length: 4 }, (_, i) => user(`old ${i}`)),
  { kind: "ContextCompaction", throughSeq: 3, text: "recap A" },
  ...Array.from({ length: 3 }, (_, i) => user(`mid ${i}`)),
  { kind: "ContextCompaction", throughSeq: 7, text: "recap B" },
  ...Array.from({ length: 2 }, (_, i) => user(`new ${i}`)),
];

test("forModelContext applies the latest-summary boundary: one summary, nothing it covers, older summaries dropped", () => {
  const view = forModelContext(stackedLog().map((item, seq) => mkItem(seq, item)));
  assertSummaryBoundary(view, "forModelContext");
  assert.deepEqual(
    view.map((e) => e.seq),
    [8, 9, 10],
    "latest summary first, then only uncovered entries",
  );
});

test("under-HARD turn: the agent sees the boundary-filtered context, not stacked summaries over raw history", async () => {
  const base = spyAgent();
  const { wrapped, seen } = captureAgent(base.agent);
  const { orch, sessions } = buildOrchestrator(wrapped, 1_000_000);
  await seed(sessions, stackedLog());

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");
  assert.equal(seen.length, 1);
  assertSummaryBoundary(seen[0]!, "under-hard");
  assert.equal(res.reply, "history:3", "summary B + the 2 uncovered entries only");
});

test("over-HARD turn with a summarizer: the rebuilt context honors the boundary", async () => {
  const base = spyAgent();
  const { wrapped, seen } = captureAgent(base.agent);
  const { orch, sessions } = buildOrchestrator(
    wrapped,
    Math.floor(tokensOf("recap B", "new 0", "new 1") * COMPACT_HARD_FRACTION),
  );
  await seed(sessions, stackedLog());

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");
  assert.equal(seen.length, 1);
  assertSummaryBoundary(seen[0]!, "over-hard");
});

test("the turn right after a pre-turn compaction replays kept turns without their thinking", async () => {
  const { wrapped, seen } = captureAgent(spyAgent().agent);
  const { orch, sessions } = buildOrchestrator(wrapped, 4_000);
  await seed(sessions, [
    user("old ".repeat(8000)),
    user("kept"),
    { kind: "Reasoning", text: "kept thinking", ...step("k", 0) },
    { kind: "AgentMessage", text: "kept reply", ...step("k", 1) },
  ]);

  assert.equal((await orch.handleTurn(turn("!histcount"))).status, "ok");
  assert.deepEqual(
    seen[0]!.map((e) => (contextSummary(e) ? "summary" : e.text)),
    ["summary", "kept", "kept reply"],
  );
});

test("over-HARD turn with NO summarizer (boundRecent fallback): the boundary still holds and the summary survives the slice", async () => {
  const base = spyAgent({ withSummarizer: false });
  const { wrapped, seen } = captureAgent(base.agent);
  const { orch, sessions } = buildOrchestrator(wrapped, budgetKeepingOnlyNewest("recap B", "new 1"));
  await seed(sessions, stackedLog());

  const res = await orch.handleTurn(turn("!histcount"));
  assert.equal(res.status, "ok");
  assert.equal(seen.length, 1);
  assertSummaryBoundary(seen[0]!, "boundRecent fallback");
  assert.ok(
    seen[0]!.some((e) => contextSummary(e)),
    "the bounding slice must keep the latest summary",
  );
});

test("the context window start never regresses as the log grows", () => {
  const items: Item[] = [];
  const add = (item: NewItem) => {
    items.push(mkItem(items.length, item));
  };
  let prevStart = -1;
  const startOf = (view: Item[]): number => {
    const summary = view.find((e) => contextSummary(e));
    return summary ? contextSummary(summary)!.throughSeq + 1 : (view[0]?.seq ?? 0);
  };
  for (let i = 0; i < 30; i++) {
    add(user(`msg ${i}`));
    if (i === 10) add({ kind: "ContextCompaction", throughSeq: 8, text: "recap 1" });
    if (i === 20) add({ kind: "ContextCompaction", throughSeq: 17, text: "recap 2" });
    const start = startOf(forModelContext(items));
    assert.ok(start >= prevStart, `window start regressed at i=${i}: ${prevStart} -> ${start}`);
    prevStart = start;
  }
});

function gatedAgent() {
  const { agent, compactCalls } = spyAgent();
  let open = (): void => {};
  const gate = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  const summarize = agent.compactHistory!;
  agent.compactHistory = async (input: CompactInput) => {
    const text = await summarize(input);
    await gate;
    return text;
  };
  return { agent, compactCalls, open };
}

async function untilTrue(what: string, predicate: () => boolean, deadlineMs = 3_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("the background pass waits out another live turn rather than throwing its summary away", async () => {
  const { agent, compactCalls, open } = gatedAgent();
  const { runs, busyThreads } = busyThreadProbe();
  const { orch, sessions } = buildOrchestrator(
    agent,
    budgetBetweenSoftAndHard(tokensOf(...msgTexts(8))),
    undefined,
    undefined,
    undefined,
    runs,
  );
  const sid = await seed(
    sessions,
    msgTexts(8).map((text) => user(text)),
  );

  assert.equal((await orch.handleTurn(turn("!histcount"))).reply, "history:8");
  await untilTrue("the background summarizer to be in flight", () => compactCalls.length === 1);

  busyThreads.add(conv.threadRef);
  open();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await summaryEntries(sessions, sid)).length, 0, "the pass wrote nothing behind the turn's back");

  busyThreads.delete(conv.threadRef);
  assert.equal((await waitForSummary(sessions, sid)).length, 1, "the summary lands once the turn is done");
  assert.equal(compactCalls.length, 1, "and the model was called exactly once for it");
});

test("a turn landing mid-summarization does not disturb the fold: it covers a prefix, the turn's entries stay", async () => {
  const { agent, compactCalls, open } = gatedAgent();
  const paddedTexts = Array.from({ length: 15 }, (_, i) => `msg ${i} ${"padding ".repeat(1000)}`);
  const { orch, sessions } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...paddedTexts)));
  const sid = await seed(
    sessions,
    paddedTexts.map((text) => user(text)),
  );

  assert.equal((await orch.handleTurn(turn("!histcount"))).reply, "history:15");
  await untilTrue("the background summarizer to be in flight", () => compactCalls.length === 1);
  const beforeTurn = ((await sessions.getItems(sid)).at(-1)?.seq ?? -1) + 1;

  assert.equal((await orch.handleTurn(turn("!histcount"))).status, "ok");
  const appended = (await sessions.getItems(sid)).filter((e) => e.seq >= beforeTurn);
  assert.ok(appended.length > 0, "the turn really did write while the summarizer was parked");

  open();
  const summaries = await waitForSummary(sessions, sid);
  assert.ok(summaries.length >= 1);
  const throughSeq = summaries[0]!.throughSeq!;
  assert.ok(
    throughSeq < appended[0]!.seq,
    `the fold covers only the prefix it summarized (through ${throughSeq}, turn started at ${appended[0]!.seq})`,
  );
  const survivors = await sessions.getItems(sid);
  for (const entry of appended) {
    assert.ok(
      survivors.some((e) => e.seq === entry.seq),
      `the turn's entry ${entry.seq} survived the fold`,
    );
  }
});

test("a summary that landed while the pass was summarizing makes it drop its own — never two overlapping folds", async () => {
  const { agent, compactCalls, open } = gatedAgent();
  const { orch, sessions } = buildOrchestrator(agent, budgetBetweenSoftAndHard(tokensOf(...msgTexts(8))));
  const sid = await seed(
    sessions,
    msgTexts(8).map((text) => user(text)),
  );

  assert.equal((await orch.handleTurn(turn("!histcount"))).reply, "history:8");
  await untilTrue("the background summarizer to be in flight", () => compactCalls.length === 1);

  const rival = { sessionId: sid };
  await sessions.append(rival, { kind: "ContextCompaction", throughSeq: 6, text: "a rival fold" });

  open();
  await new Promise((r) => setTimeout(r, 300));
  const summaries = await summaryEntries(sessions, sid);
  assert.equal(summaries.length, 1, "only the rival fold — the stale one was dropped");
  assert.equal(summaries[0]!.text, "a rival fold");
});

test("the token estimate counts the environment note persisted on a user entry", () => {
  const environment = `<environment>\n${"## What you remember\nlikes terse replies. ".repeat(40)}\n</environment>`;
  const bare = mkItem(1, user("hi"));
  const withEnv = mkItem(2, { kind: "UserMessage", text: "hi", body: { environment } });
  const delta = estimateHistoryTokens([withEnv]) - estimateHistoryTokens([bare]);
  assert.ok(delta >= countTokens(environment) * 0.9, `environment tokens must be counted (delta ${delta})`);
});
