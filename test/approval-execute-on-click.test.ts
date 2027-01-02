import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "../src/agent/agent-run.ts";
import { declineWakesSubagent, withdrawCallApprovals } from "../src/core/orchestrator/approvals.ts";
import { approvedCallsOnEarlierAttempt } from "../src/core/orchestrator/earlier-approvals.ts";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import type { AgentTurnInput, SteeredApproval } from "../src/agent/agent.ts";
import type { Item, NewItem } from "../src/sessions/items.ts";
import { DuplicateCallError } from "../src/sessions/session-store.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import type { ScopeId, TurnRequest } from "../src/types.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import { testDatabaseUrl, createTestMapTables } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";
import { gatedSse, sse, textReplyEvents } from "./support/gateway-stream.ts";

type Sink = Item[];
type ProviderMessage = { role: string; content: Array<Record<string, unknown>> | string };

const scope = personalScope("tester") as ScopeId;

function turnInput(sessionId: string, sink: Sink, overrides: Partial<AgentTurnInput>): AgentTurnInput {
  let seq = 1;
  return {
    session: { id: sessionId } as AgentTurnInput["session"],
    input: "carry on",
    systemPrompt: "BASE",
    history: [],
    tools: {} as ToolContext,
    scopeLabel: scope,
    orgScopeId: "org:test" as ScopeId,
    emit: async (item: NewItem) => {
      const stored = { body: {}, ...item, sessionId, seq: seq++, createdAt: Date.now() } as Item;
      sink.push(stored);
      return stored;
    },
    recordModelCall: () => {},
    ...overrides,
  };
}

function toolResults(messages: ProviderMessage[]): Array<Record<string, unknown>> {
  return messages.flatMap((m) =>
    Array.isArray(m.content) ? m.content.filter((block) => block.type === "tool_result") : [],
  );
}

test("an approved call runs once, exactly as stored, before the model sees the approval turn", async (t) => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const sink: Sink = [];
  const queries: string[] = [];
  const requests: ProviderMessage[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push((JSON.parse(String(init?.body ?? "{}")) as { messages?: ProviderMessage[] }).messages ?? []);
    return sse(textReplyEvents("the reminder is scheduled"));
  });
  const result = await agent.runTurn(
    turnInput("approved-pre", sink, {
      input: "(approval note)",
      tools: {
        async history(q: string) {
          queries.push(q);
          return ["user#1: reminder goes out at noon Taipei time"];
        },
      } as unknown as ToolContext,
      approvedToolCalls: [
        {
          callId: "approved_req1_ab12",
          requestId: "req1",
          tool: "history",
          input: { query: "noon" },
        },
      ],
    }),
  );
  assert.equal(result.reply, "the reminder is scheduled");
  assert.deepEqual(queries, ["noon"], "the stored arguments ran once; the model did not re-propose them");
  assert.deepEqual(
    sink.slice(0, 2).map((item) => item.kind),
    ["ToolCall", "ToolResult"],
  );
  for (const item of sink.slice(0, 2)) {
    assert.equal(item.callId, "approved_req1_ab12");
    assert.equal(item.body.approvedRequestId, "req1");
  }
  assert.equal(requests.length, 1);
  const flattened = JSON.stringify(requests[0]);
  const resultAt = flattened.indexOf("noon Taipei time");
  assert.ok(resultAt > 0, "the approved call's result reaches the model");
  assert.ok(flattened.indexOf("(approval note)") > resultAt, "the result precedes the approval turn's note");
  assert.equal(toolResults(requests[0]!).length, 1);
});

test("an approved call whose tool is missing records an error result instead of failing the turn", async (t) => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const sink: Sink = [];
  t.mock.method(globalThis, "fetch", async () => sse(textReplyEvents("noted")));
  await agent.runTurn(
    turnInput("approved-missing", sink, {
      readOnly: true,
      approvedToolCalls: [{ callId: "approved_req9_cd34", requestId: "req9", tool: "no_such_tool", input: {} }],
    }),
  );
  const result = sink.find((item) => item.kind === "ToolResult");
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.match(String(result.text), /not available on this turn/);
});

test("an approved call whose call id is already recorded does not run again", async (t) => {
  const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
  const sink: Sink = [];
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async () => sse(textReplyEvents("noted")));
  const call = { callId: "approved_req5_1700", requestId: "req5", tool: "history", input: { query: "noon" } };
  const base = turnInput("approved-dup", sink, {});
  await agent.runTurn({
    ...base,
    tools: {
      async history(q: string) {
        queries.push(q);
        return ["ran"];
      },
    } as unknown as ToolContext,
    approvedToolCalls: [call],
    emit: async (item) => {
      if (item.kind === "ToolCall" && item.callId === call.callId)
        throw new DuplicateCallError("approved-dup", [call.callId]);
      return base.emit(item);
    },
  });
  assert.deepEqual(queries, [], "the database's one-call-per-id rule stops a second run before the tool executes");
});

function approvalRequest(requestId: string, approved: boolean): TurnRequest {
  return {
    surface: "slack",
    actor: { externalId: "U1", displayName: "Gabrielle" },
    conversation: { kind: "dm", threadRef: "dm:U1:t1" },
    text: "make the reminder",
    approval: { requestId, approved, ...(approved ? { scope: "once" as const } : {}) },
  };
}

for (const approved of [true, false]) {
  test(`a ${approved ? "approval" : "denial"} clicked during a live run reaches that run's model`, async (t) => {
    const signals = createPostgresRunSignalStore(testDatabaseUrl());
    const agent = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }), signals });
    const runId = `run-live-approval-${approved}-${randomUUID()}`;
    const sink: Sink = [];
    const queries: string[] = [];
    const requests: ProviderMessage[][] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const decided: TurnRequest[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push((JSON.parse(String(init?.body ?? "{}")) as { messages?: ProviderMessage[] }).messages ?? []);
      if (requests.length === 1) {
        setTimeout(() => {
          void signals.send(runId, {
            kind: "steer",
            text: "[approval decision]",
            ts: "approval:req2",
            dedupeKey: `approval:${runId}`,
            request: approvalRequest("req2", approved),
          });
        }, 30);
        return gatedSse(textReplyEvents("looking at the sheet"), released);
      }
      return sse(textReplyEvents("all set"));
    });
    const result = await agent.runTurn(
      turnInput(`live-${approved}`, sink, {
        runId,
        tools: {
          async history(q: string) {
            queries.push(q);
            return ["user#4: reminder created as push 18767"];
          },
        } as unknown as ToolContext,
        resolveSteeredApproval: async (request): Promise<SteeredApproval> => {
          decided.push(request);
          setTimeout(release, 200);
          if (!request.approval?.approved) return { kind: "denied", summary: "history", approver: "Gabrielle" };
          return {
            kind: "run",
            summary: "history",
            approver: "Gabrielle",
            call: { callId: "approved_req2_ef56", requestId: "req2", tool: "history", input: { query: "push" } },
          };
        },
      }),
    );
    assert.equal(result.reply, "all set");
    assert.equal(decided.length, 1, "the decision is resolved once");
    assert.deepEqual(queries, approved ? ["push"] : [], approved ? "the approved call ran once" : "nothing ran");
    assert.deepEqual(await signals.pending(runId), [], "the decision signal is acknowledged");
    assert.equal(requests.length, 2);
    const followUp = JSON.stringify(requests[1]);
    if (approved) {
      assert.match(followUp, /push 18767/);
      const recorded = sink.filter((item) => item.body.approvedRequestId === "req2");
      assert.deepEqual(
        recorded.map((item) => item.kind),
        ["ToolCall", "ToolResult"],
      );
      const notes = sink.filter((item) => item.kind === "Wake");
      assert.equal(notes.length, 1, "the live note is recorded once");
      assert.doesNotMatch(JSON.stringify(notes[0]), /push 18767/, "the recorded note does not repeat the result");
    } else {
      assert.doesNotMatch(followUp, /push 18767/, "nothing ran, so no result reaches the model");
      assert.ok(!sink.some((item) => item.kind === "ToolCall"));
    }
  });
}

test("a retried turn only finishes approved calls the same person decided", () => {
  const call = { callId: "approved_req3_ef01", requestId: "req3", tool: "history", input: { query: "noon" } };
  const decided = {
    sessionId: "s",
    createdAt: 1,
    seq: 1,
    kind: "ElicitationResponse",
    elicitId: "req3",
    approved: true,
    author: "U1",
    body: { command: "history", scope: "once", call, approvalKey: "tool-call:abc" },
  } as unknown as Item;
  assert.equal(approvedCallsOnEarlierAttempt([decided], "U2").unstarted.length, 0);
  assert.deepEqual(approvedCallsOnEarlierAttempt([decided], "U1").unstarted, [{ call, approvalKey: "tool-call:abc" }]);
  const declined = { ...decided, approved: false, body: { command: "history", summary: "noon" } } as unknown as Item;
  const earlier = approvedCallsOnEarlierAttempt([declined], "U1");
  assert.deepEqual([...earlier.declined], [["req3", "noon"]]);
  assert.equal(approvedCallsOnEarlierAttempt([declined], "U2").declined.size, 0);
  const allowed = { ...decided, body: { command: "rm -r x", approvalKey: "rule:rm" } } as unknown as Item;
  assert.deepEqual(
    [...approvedCallsOnEarlierAttempt([allowed], "U1").allowed],
    [["req3", { operation: "rm -r x", approvalKey: "rule:rm" }]],
  );
  const ranAfter = { ...decided, seq: 2, kind: "ToolCall", body: {} } as unknown as Item;
  assert.equal(approvedCallsOnEarlierAttempt([allowed, ranAfter], "U1").allowed.size, 0);
  const wakes = (parentSessionId: string | undefined, typed: boolean) =>
    declineWakesSubagent({ requestId: "req3", approved: false }, { parentSessionId }, typed, null, earlier);
  assert.deepEqual([wakes("parent", false), wakes("parent", true), wakes(undefined, false)], [true, false, false]);
});

test("withdrawing a card that a concurrent click already decided reports and audits nothing", async () => {
  const url = testDatabaseUrl();
  const withdrawCore = createPgPool(url);
  const clickCore = createPgPool(url);
  try {
    const key = `tool-call:${"a".repeat(64)}`;
    const record = {
      sessionId: "s1",
      command: "example_send",
      approvalKey: key,
      call: { tool: "example_send", input: {} },
      request: { actor: { id: "internal:U1", externalId: "U1" } },
    } as unknown as PendingApprovalRecord;
    await createTestMapTables(url, { withdraw_race_approvals: ["sessionId"] });
    const pending = createPostgresMap<PendingApprovalRecord>(withdrawCore, "withdraw_race_approvals", ["sessionId"]);
    const clicked = createPostgresMap<PendingApprovalRecord>(clickCore, "withdraw_race_approvals", ["sessionId"]);
    await pending.put("r1", record);
    let claimedByClick: PendingApprovalRecord | null = null;
    const racing = {
      ...pending,
      selectEntries: async (...args: Parameters<typeof pending.selectEntries>) => {
        const rows = await pending.selectEntries(...args);
        claimedByClick = await clicked.take("r1");
        return rows;
      },
    } as typeof pending;
    const audited: unknown[] = [];
    const out = await withdrawCallApprovals(racing, "s1", "U1", "a".repeat(12), (event) => audited.push(event));
    assert.ok(claimedByClick, "the click claimed the row");
    assert.deepEqual(out.withdrawn, []);
    assert.equal(audited.length, 0);

    await pending.put("r2", record);
    const withdrawn = await withdrawCallApprovals(pending, "s1", "U1", "a".repeat(12), (event) => audited.push(event));
    assert.deepEqual(withdrawn.withdrawn, ["example_send"]);
    assert.equal(audited.length, 1);
    assert.equal(await pending.get("r2"), null);
  } finally {
    await withdrawCore.close();
    await clickCore.close();
  }
});
