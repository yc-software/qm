import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testMigratedDatabaseUrl } from "./support/test-database.ts";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { runApprovedToolCall, type BridgedTool } from "../src/agent/turn-support.ts";
import type { Agent, AgentTurnInput, AgentTurnResult } from "../src/agent/agent.ts";
import type { PersonaResult } from "../src/personas/persona-service.ts";
import { approvalMessage } from "../src/slack/approval-cards.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";

const ALICE = "U_ALICE";
const BOB = "U_BOB";
const CAROL = "U_CAROL";
const DAN = "U_DAN";

function ok<T>(result: PersonaResult<T>): T {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return (result as { value: T }).value;
}

type ScriptFn = (ctx: {
  turn: AgentTurnInput;
  call: (name: string, params: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  toolNames: string[];
}) => Promise<string>;

function scriptedAgent(
  run: ScriptFn,
  wakes: Array<{ input: string; actorId?: string; sessionId?: string; runId?: string }>,
): Agent {
  let seq = 0;
  return {
    async runTurn(turn: AgentTurnInput): Promise<AgentTurnResult> {
      if (turn.input.startsWith("Another bot ")) {
        wakes.push({
          input: turn.input,
          ...(turn.runtimeActorId ? { actorId: turn.runtimeActorId } : {}),
          ...(turn.session?.id ? { sessionId: turn.session.id } : {}),
          ...(turn.runId ? { runId: turn.runId } : {}),
        });
        return { reply: "wake-ack" };
      }
      await turn.emit({
        kind: "UserMessage",
        text: turn.input,
        ...(turn.runtimeActorId ? { author: turn.runtimeActorId } : {}),
        body: {},
      });
      const ref: ToolContextRef = {
        current: turn.tools,
        emit: (item) => turn.emit(item),
        scopeLabel: turn.scopeLabel,
        orgScopeId: turn.orgScopeId,
        pendingApprovals: [],
        toolApprovalGate: turn.toolApprovalGate,
        approvalUnavailable: turn.approvalUnavailable,
      };
      const tools = createAgentTools(ref, {
        sessionTools: Boolean(turn.tools.sessionSyscalls),
        botsTool: Boolean(turn.tools.botExchange),
      });
      const bridged = tools as unknown as BridgedTool[];
      const call = async (name: string, params: Record<string, unknown>) => {
        const tool = bridged.find((t) => t.name === name);
        if (!tool) return { text: `[missing tool ${name}]`, isError: true };
        const res = (await tool.execute(`c_${++seq}`, params)) as {
          content: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        const body = res.content.map((c) => c.text ?? "").join("\n");
        return {
          text: body,
          isError: Boolean(res.isError) || body.startsWith("[error]") || body.startsWith("[blocked"),
        };
      };
      let approvedText = "";
      if (turn.approvedToolCalls?.length) {
        for (const approved of turn.approvedToolCalls) {
          const ran = await runApprovedToolCall(approved, ref, bridged, {});
          approvedText += ran.text;
        }
        return { reply: approvedText || "approved" };
      }
      const reply = await run({ turn, call, toolNames: tools.map((t) => t.name) });
      return {
        reply: ref.pausedOnApproval ? "" : reply,
        ...(ref.pausedOnApproval ? { pausedOnApproval: true } : {}),
        ...(ref.pendingApprovals?.length ? { pendingApprovals: ref.pendingApprovals } : {}),
      };
    },
    async oneShot() {
      return "{}";
    },
  };
}

test("bots tool gates on personas flag, delivers 0-click shared-access round-trips, and enforces A1 approval + C1 delivery", async () => {
  const dbUrl = testMigratedDatabaseUrl();
  let handler: ScriptFn = async () => "ok";
  const wakes: Array<{ input: string; actorId?: string; sessionId?: string; runId?: string }> = [];
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "bot-exchange-")), databaseUrl: dbUrl }), {
    agent: scriptedAgent((ctx) => handler(ctx), wakes),
  });
  const { app } = built;
  const personas = app.personas!;
  const tenant = ambientTenant();
  const ps = (u: string) => scopeId("personal", u);
  const dmRef = (u: string, slug: string) => `web:${u}:${slug}`;
  const dm = (u: string, slug: string): TurnRequest["conversation"] => ({
    kind: "dm",
    threadRef: dmRef(u, slug),
    audience: [{ externalId: u }],
  });

  let sawBots = true;
  handler = async ({ toolNames }) => {
    sawBots = toolNames.includes("bots");
    return "hi";
  };
  const offTurn = await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "off"),
    text: "hello",
  });
  assert.equal(offTurn.status, "ok", JSON.stringify(offTurn));
  assert.equal(sawBots, false);

  for (const u of [ALICE, BOB, CAROL, DAN]) await built.featureFlags.setEnabled("personas", ps(u), true, "admin");
  const qa = ok(await personas.create(ALICE, { name: "QA Bot", description: "Checks CI status" }));
  const fin = ok(
    await personas.create(BOB, { name: "Finance Bot", description: "Q4 runway", instructions: "Secret." }),
  );
  const priv = ok(await personas.create(BOB, { name: "Secret Bot", description: "Hidden" }));
  ok(
    await personas.setAccess(BOB, fin.id, [
      { scopeId: ps(BOB), role: "owner" },
      { scopeId: ps(ALICE), role: "ask" },
    ]),
  );

  handler = async ({ call }) => {
    const listed = await call("bots", { action: "list" });
    assert.match(listed.text, /QA Bot/);
    assert.match(listed.text, /Finance Bot/);
    assert.doesNotMatch(listed.text, /Secret Bot/);
    const missPriv = await call("bots", { action: "ask", bot: priv.name, question: "hi" });
    const missNone = await call("bots", { action: "ask", bot: "Nope", question: "hi" });
    assert.equal(missPriv.isError, true);
    assert.equal(missNone.isError, true);
    assert.match(missPriv.text, /No askable bot matched/);
    assert.match(missNone.text, /No askable bot matched/);
    const noPin = await call("bots", { action: "ask", bot: "QA Bot", question: "ready?" });
    assert.equal(noPin.isError, true);
    assert.match(noPin.text, /doesn't have a pinned chat yet/);
    return "checked";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "main"),
    text: "check",
  });

  await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "qa-pin"),
    personaId: qa.id,
    text: "seed qa",
  });
  const qaSess = (await built.sessions.getByThread(dmRef(ALICE, "qa-pin")))!;
  await built.sessions.pinSession(tenant, scopeId("persona", qa.id), qaSess.id, ALICE);

  let sameOwnerAskId = "";
  handler = async ({ call }) => {
    const res = await call("bots", { action: "ask", bot: "QA Bot", question: "Are tests green?" });
    assert.equal(res.isError, false, res.text);
    sameOwnerAskId = /askId: (ask-[a-f0-9]+)/.exec(res.text)?.[1] ?? "";
    assert.ok(sameOwnerAskId);
    return "asked qa";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "main"),
    text: "ask qa",
  });

  const qaQueued = await built.runs.inFlightForThread(dmRef(ALICE, "qa-pin"));
  const qaWake = wakes.find((w) => w.sessionId === qaSess.id && w.actorId === ALICE);
  const qaRun = qaQueued[0] ?? (qaWake?.runId ? await built.runs.get(qaWake.runId) : null);
  assert.ok(qaRun);
  assert.equal(qaRun.request.sessionMessageDepth, 1);

  handler = async ({ call }) => {
    const listed = await call("bots", { action: "list" });
    assert.match(listed.text, new RegExp(sameOwnerAskId));
    assert.match(listed.text, /Are tests green\?/);
    const replied = await call("bots", { action: "reply", askId: sameOwnerAskId, text: "All 30 checks are green." });
    assert.equal(replied.isError, false, replied.text);
    assert.match(replied.text, /Delivered reply/);
    return "replied qa";
  };
  const qaTurn = await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "qa-pin"),
    personaId: qa.id,
    text: "handle qa ask",
  });
  assert.equal(qaTurn.status, "ok");
  const aliceSess = (await built.sessions.getByThread(dmRef(ALICE, "main")))!;
  const aliceBackRuns = await built.runs.inFlightForThread(dmRef(ALICE, "main"));
  assert.ok(aliceBackRuns.length >= 1 || wakes.some((w) => w.sessionId === aliceSess.id));
  let sawQaReply = "";
  handler = async ({ call }) => {
    const mail = await call("subagents", { action: "wait", timeoutMs: 0 });
    sawQaReply = mail.text;
    return "got qa reply";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "main"),
    text: "read reply",
  });
  assert.match(sawQaReply, /Reply from QA Bot/);
  assert.match(sawQaReply, /All 30 checks are green\./);
  assert.ok(aliceSess.id);

  await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "seed fin",
  });
  const finSess = (await built.sessions.getByThread(dmRef(BOB, "fin-pin")))!;
  await built.sessions.pinSession(tenant, scopeId("persona", fin.id), finSess.id, BOB);

  await built.directory.replace(
    [
      { principalId: ALICE, displayName: "Alice", type: "internal" },
      { principalId: BOB, displayName: "Bob", type: "internal" },
      { principalId: CAROL, displayName: "Carol", type: "internal" },
      { principalId: DAN, displayName: "Dan", type: "internal" },
    ],
    Date.now(),
  );
  const setSalesMembers = (members: string[]) =>
    built.directory.replaceChannels(
      [{ channelId: "C_SALES", name: "sales", isPrivate: true }],
      members.map((principalId) => ({ channelId: "C_SALES", principalId })),
      Date.now(),
      ["C_SALES"],
    );
  await setSalesMembers([ALICE, CAROL]);
  const salesConv: TurnRequest["conversation"] = {
    kind: "channel",
    threadRef: "slack:C_SALES:1",
    channelRef: "C_SALES",
    channelName: "sales",
    isPrivate: true,
    audience: [{ externalId: ALICE }, { externalId: CAROL }],
    publishMembers: [{ externalId: ALICE }, { externalId: CAROL }],
  };

  let crossAskId = "";
  handler = async ({ call }) => {
    const res = await call("bots", { action: "ask", bot: "Finance Bot", question: "What is our Q4 runway?" });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, /notified its owner/);
    crossAskId = /askId: (ask-[a-f0-9]+)/.exec(res.text)?.[1] ?? "";
    assert.ok(crossAskId);
    return "asked fin";
  };
  await app.turn({
    surface: "slack",
    surfaceOrigin: { author: { surface: "slack", account: ALICE }, workspace: "T1", audience: "internal" },
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: salesConv,
    text: "ask finance",
  });
  assert.equal((await built.runs.inFlightForThread(dmRef(BOB, "fin-pin"))).length, 0);

  const longAnswer = `Q4 runway is 18 months with room for 2 engineers. ${"Detailed budget summary line. ".repeat(26)}END_VERBATIM`;
  assert.ok(longAnswer.length > 700);
  let sawPendingNote = "";
  handler = async ({ turn, call }) => {
    sawPendingNote = turn.environment ?? "";
    const badSecret = await call("bots", {
      action: "reply",
      askId: crossAskId,
      text: `Key is ${["sk", "1234567890abcdef1234567890abcdef"].join("-")}`,
    });
    assert.equal(badSecret.isError, true);
    assert.match(badSecret.text, /secret-shaped text/);
    await call("memory", { action: "read" });
    await turn.emit({
      kind: "ToolCall",
      callId: "mcp_1",
      tool: "search_messages",
      body: { mcpServer: "gmail", q: "runway" },
    });
    const paused = await call("bots", { action: "reply", askId: crossAskId, text: longAnswer });
    assert.match(paused.text, /needs human approval/);
    return "drafted";
  };
  const draftTurn = await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "draft reply",
  });
  assert.match(sawPendingNote, new RegExp(crossAskId));
  assert.equal(draftTurn.status, "pending_approval");
  const card = draftTurn.pendingApprovals![0]!;
  assert.deepEqual(card.grantModes, { session: false, always: false });
  assert.equal((card.call?.input as { askId?: string })?.askId, crossAskId);
  assert.equal((card.call?.input as { text?: string })?.text, longAnswer);
  assert.match(card.command, /END_VERBATIM/);
  assert.match(card.summaryDetail ?? "", /To: .*2 people.*Shared-chat members can invite others later\./);
  assert.match(card.summaryDetail ?? "", /Sources read: .*memory.*gmail\/search_messages/);
  const slackMsg = approvalMessage([card]);
  assert.match(JSON.stringify(slackMsg.blocks), /END_VERBATIM/);
  assert.match(JSON.stringify(slackMsg.blocks), /Sources read:/);

  handler = async () => "declined";
  await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "",
    approval: { requestId: card.requestId, approved: false, scope: "once" },
  });
  assert.equal((await built.runs.inFlightForThread("slack:C_SALES:1")).length, 0);

  handler = async ({ call }) => {
    await call("bots", { action: "reply", askId: crossAskId, text: longAnswer });
    return "redrafted";
  };
  const draft2 = await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "draft again",
  });
  assert.equal(draft2.status, "pending_approval");
  const card2 = draft2.pendingApprovals![0]!;

  const approveRes = await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "",
    approval: { requestId: card2.requestId, approved: true, scope: "once" },
  });
  assert.equal(approveRes.status, "ok");
  assert.match(approveRes.reply ?? "", /Delivered reply/);

  let sawFinReply = "";
  handler = async ({ call }) => {
    sawFinReply = (await call("subagents", { action: "wait", timeoutMs: 0 })).text;
    return "relayed";
  };
  await app.turn({
    surface: "slack",
    surfaceOrigin: { author: { surface: "slack", account: ALICE }, workspace: "T1", audience: "internal" },
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: salesConv,
    text: "check mail",
  });
  assert.match(sawFinReply, /Reply from Finance Bot \(approved by Bob\)/);
  assert.match(sawFinReply, /END_VERBATIM/);

  let dupErr = "";
  handler = async ({ call }) => {
    dupErr = (await call("bots", { action: "reply", askId: crossAskId, text: "again" })).text;
    return "dup";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "dup reply",
  });
  assert.match(dupErr, /already answered/);

  let ask2Id = "";
  handler = async ({ call }) => {
    const r = await call("bots", { action: "ask", bot: "Finance Bot", question: "Second question?" });
    ask2Id = /askId: (ask-[a-f0-9]+)/.exec(r.text)?.[1] ?? "";
    return "asked 2";
  };
  await app.turn({
    surface: "slack",
    surfaceOrigin: { author: { surface: "slack", account: ALICE }, workspace: "T1", audience: "internal" },
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: salesConv,
    text: "ask 2",
  });
  handler = async ({ call }) => {
    await call("bots", { action: "reply", askId: ask2Id, text: "Second answer." });
    return "drafted 2";
  };
  const draft3 = await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "draft 2",
  });
  assert.equal(draft3.status, "pending_approval");
  await setSalesMembers([ALICE, CAROL, DAN]);
  const grewRes = await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "",
    approval: { requestId: draft3.pendingApprovals![0]!.requestId, approved: true, scope: "once" },
  });
  assert.match(grewRes.reply ?? "", /audience grew/);

  await setSalesMembers([ALICE, CAROL]);
  ok(await personas.setAccess(BOB, fin.id, [{ scopeId: ps(BOB), role: "owner" }]));
  let revokedErr = "";
  handler = async ({ call }) => {
    revokedErr = (await call("bots", { action: "reply", askId: ask2Id, text: "After revoke." })).text;
    return "revoked";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: BOB, displayName: "Bob" },
    conversation: dm(BOB, "fin-pin"),
    personaId: fin.id,
    text: "after revoke",
  });
  assert.match(revokedErr, /Access revoked/);

  let depthErr = "";
  handler = async ({ call }) => {
    depthErr = (await call("bots", { action: "ask", bot: "QA Bot", question: "loop?" })).text;
    return "loop";
  };
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE, displayName: "Alice" },
    conversation: dm(ALICE, "main"),
    origin: { kind: "automation" },
    privateSessionMessage: true,
    sessionMessageDepth: 8,
    readOnly: true,
    text: "depth cap",
  });
  assert.match(depthErr, /8 bot or conversation hops/);
});
