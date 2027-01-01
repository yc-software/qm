import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { freshApp, internalActor, dm, channel, signedConfig } from "./support/orchestrator-app.ts";
import { mockHeldTurns } from "./support/mock-agent.ts";
import { createSlackCoreClient, type SlackCoreClientDeps } from "../src/api/slack-core-client.ts";
import { approvalCardId } from "../src/core/approval-id.ts";
import {
  BOT_REQUESTER_APPROVAL_NOTE,
  BOT_REQUESTER_REFUSAL,
  undeliverableApprovalNote,
} from "../src/core/approval-requester.ts";
import { fullAutonomyCall, fullAutonomyKey, fullAutonomyTurn } from "../src/auto-pilot/full-autonomy.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { turnToolRef } from "../src/agent/turn-open.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { testCapability } from "./support/session-syscalls.ts";
import { settle } from "./support/settle.ts";
import type { Cron } from "../src/triggers/types.ts";
import { scopeId, type Session, type TurnRequest } from "../src/types.ts";
import { withCommandRules } from "./support/command-rules.ts";
import type { TurnExtra } from "./support/turn-extra.ts";
import { isHidden, isUserItem } from "../src/sessions/items.ts";
import { principalDestination } from "../src/reach/reach.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

test("read/write round-trip through the workspace", async () => {
  const { app } = freshApp();
  const w = await app.turn(dm("!write notes.md hello-workspace"));
  assert.equal(w.status, "ok");
  const r = await app.turn(dm("!read notes.md"));
  assert.equal(r.status, "ok");
  assert.match(r.reply ?? "", /hello-workspace/);
});

test("an approval pause persists timing on its boundary entry", async () => {
  const { app } = freshApp();
  const before = Date.now();
  const first = await app.turn(dm("!paused-approval git push --force origin main"));
  assert.equal(first.status, "ok");
  assert.ok(first.pendingApprovals?.length);
  const paused = await app.getSession(first.sessionId!);
  const boundary = paused!.items.findLast((item) => item.body.blocked === "needs_approval");
  assert.ok(boundary);
  const timing = boundary.body as { workStartedAt: number; workFinishedAt: number };
  assert.ok(timing.workStartedAt >= before);
  assert.ok(timing.workFinishedAt >= timing.workStartedAt);
  assert.ok(timing.workFinishedAt <= boundary.createdAt);
});

test("dangerous command pauses for HiLO approval, then proceeds when approved", async () => {
  const { app, runs } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals?.[0];
  assert.ok(pending);
  assert.match(pending!.reason, /force push/);

  const approved = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending!.requestId, approved: true },
    }),
  );
  assert.equal(approved.status, "ok");
  const [resumed, paused] = await runs.list({ threadRef: "dm:U1:t1", limit: 2 });
  assert.deepEqual(resumed!.request.origin, paused!.request.origin, "the resumed message keeps its id");

  const found = await app.getSession(approved.sessionId!);
  const userEntries = found!.items.filter(isUserItem);
  assert.equal(userEntries.length, 2, "the approval continuation re-records the turn input");
  const [original, replay] = userEntries as [(typeof userEntries)[0], (typeof userEntries)[0]];
  assert.notEqual(isHidden(original), true, "the human's original message stays visible");
  assert.equal(
    isHidden(replay),
    true,
    "the continuation's replay is hidden so the chat never shows the human saying it twice",
  );
});

test("a bot-requested turn never opens an approval when a command is gated", async () => {
  const built = await withCommandRules(freshApp());
  const res = await built.app.turn(dm("!run git push --force origin main", { botActor: true }));
  assert.equal(res.status, "refused");
  assert.equal(res.reason, BOT_REQUESTER_REFUSAL);
  assert.equal(res.pendingApprovals, undefined);
  assert.equal((await built.deliveries.pending("principal")).length, 0);
});

test("a bot-requested turn tells the agent that approvals are unavailable", async () => {
  const { app } = freshApp();
  const res = await app.turn(dm("!approval-note", { botActor: true }));
  assert.equal(res.status, "ok");
  assert.equal(res.reply, BOT_REQUESTER_APPROVAL_NOTE);
  assert.equal((await app.turn(dm("!approval-note"))).reply, "approvals available");
});

test("a command-approval card that fails terminally settles the approval as declined", async () => {
  const built = await withCommandRules(freshApp());
  const first = await built.app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const requestId = first.pendingApprovals![0]!.requestId;
  const card = await built.deliveries.enqueue({
    destination: { ...principalDestination("U1", "U1"), commandApprovalId: requestId },
    text: "Approval needed",
    idempotencyKey: "test-card",
  });
  await built.app.failDelivery(card.id, "cannot_dm_bot");
  assert.equal(await built.app.getApproval(requestId), null);
  const items = (await built.app.getSession(first.sessionId!))!.items;
  const decision = items.find((item) => item.kind === "ElicitationResponse" && item.elicitId === requestId);
  assert.equal(decision?.approved, false);
  assert.ok(
    items.some((item) => isHidden(item) && (item.text ?? "").startsWith(undeliverableApprovalNote("cannot_dm_bot"))),
  );
  const follow = await built.app.turn(dm("what happened?"));
  assert.notEqual(follow.status, "pending_approval");
});

test("a pending command approval doesn't hold up follow-up input in the same thread", async () => {
  const { app } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;

  const followUp = await app.turn(dm("actually, what were we doing?"));
  assert.equal(followUp.status, "ok");
  assert.equal(followUp.sessionId, first.sessionId);

  const found = await app.getSession(first.sessionId!);
  assert.equal(
    found!.items.some((e) => isUserItem(e) && (e.text ?? "").includes("what were we doing")),
    true,
    "the follow-up runs in the same conversation",
  );

  const approved = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true },
    }),
  );
  assert.equal(approved.status, "ok");
});

test("a second click on an already-consumed approval refuses instead of re-running the command", async () => {
  const { app, auditLog } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;

  const approved = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true, scope: "session" },
    }),
  );
  assert.equal(approved.status, "ok");

  const again = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true, scope: "session" },
    }),
  );
  assert.equal(again.status, "refused", "a consumed approval must never fall through to a fresh full turn");
  assert.match(again.reason ?? "", /approval request expired/);
  assert.equal(
    again.refusalKind,
    "approval_expired",
    "surfaces mark the card from this kind, not from the reason text",
  );

  const found = await app.getSession(approved.sessionId!);
  const userEntries = found!.items.filter(isUserItem);
  assert.equal(userEntries.length, 2, "the duplicate click never replays the gated command");

  const refusal = (await auditLog.events(tenant)).find(
    (event) => event.action === "command_approval.approve" && event.status === "refused",
  );
  assert.match(refusal?.detail ?? "", /expired/, "the refusal is audited as an expired-approval attempt");
});

test("an approval id from another conversation refuses there and stays approvable where it was requested", async () => {
  const { app, auditLog } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;

  const elsewhere = await app.turn(
    dm("!run git push --force origin main", {
      conversation: { kind: "dm", threadRef: "dm:U1:t2" },
      approval: { requestId: pending.requestId, approved: true },
    }),
  );
  assert.equal(elsewhere.status, "refused");
  assert.match(elsewhere.reason ?? "", /approval request expired/);
  const refusal = (await auditLog.events(tenant)).find(
    (event) => event.action === "command_approval.approve" && event.status === "refused",
  );
  assert.match(refusal?.detail ?? "", /foreign_session/, "the audit distinguishes a cross-conversation replay");

  const approved = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true },
    }),
  );
  assert.equal(approved.status, "ok", "the misdirected click left the original approval intact");
});

test("a bystander presenting someone else's blocking requestId stays sealed out and consumes nothing", async () => {
  const { app, auditLog } = await withCommandRules(freshApp());
  const bystander = { externalId: "U2" };
  const first = await app.turn(channel("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;

  const hijackApprove = await app.turn(
    channel("!run git push --force origin main", {
      actor: bystander,
      approval: { requestId: pending.requestId, approved: true, scope: "always" },
    }),
  );
  assert.equal(hijackApprove.status, "pending_approval", "the seal holds — no turn runs for the bystander");
  assert.equal(hijackApprove.pendingApprovals, undefined, "and the seal reveals nothing about the request");

  const hijackDeny = await app.turn(
    channel("!run git push --force origin main", {
      actor: bystander,
      approval: { requestId: pending.requestId, approved: false },
    }),
  );
  assert.equal(hijackDeny.status, "pending_approval");
  assert.equal(hijackDeny.pendingApprovals, undefined);

  const sealedRefusals = (await auditLog.events(tenant)).filter(
    (event) => event.principalId === "U2" && event.status === "refused" && event.action.startsWith("command_approval."),
  );
  assert.equal(sealedRefusals.length, 2, "both sealed-thread hijack attempts leave an audit trail");
  for (const refusal of sealedRefusals) assert.match(refusal.detail ?? "", /sealed_thread/);

  const approved = await app.turn(
    channel("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true },
    }),
  );
  assert.equal(approved.status, "ok", "the bystander's clicks neither granted nor destroyed the approval");
});

test("only the requester can approve or deny a collected approval; a bystander is refused and audited", async () => {
  const { app, auditLog } = freshApp();
  const bystander = { externalId: "U2" };
  const first = await app.turn(channel("!collect-approval zz-cmd"));
  assert.equal(first.status, "ok");
  const pending = first.pendingApprovals![0]!;
  assert.equal(pending.blocksInput, false, "a collected approval does not seal the thread");

  const hijackApprove = await app.turn(
    channel("run it already", {
      actor: bystander,
      approval: { requestId: pending.requestId, approved: true, scope: "always" },
    }),
  );
  assert.equal(hijackApprove.status, "refused");
  assert.match(hijackApprove.reason ?? "", /only the person who requested/);

  const hijackDeny = await app.turn(
    channel("no, drop it", {
      actor: bystander,
      approval: { requestId: pending.requestId, approved: false },
    }),
  );
  assert.equal(hijackDeny.status, "refused");
  assert.match(hijackDeny.reason ?? "", /only the person who requested/);

  const refusals = (await auditLog.events(tenant)).filter(
    (event) => event.principalId === "U2" && event.status === "refused" && event.action.startsWith("command_approval."),
  );
  assert.equal(refusals.length, 2, "both hijack attempts are audited");
  for (const refusal of refusals) {
    assert.match(refusal.detail ?? "", /not_requester/);
    assert.match(refusal.detail ?? "", /U1/, "the audit names the real requester");
  }

  const approved = await app.turn(
    channel("!collect-approval zz-cmd", {
      approval: { requestId: pending.requestId, approved: true },
    }),
  );
  assert.equal(approved.status, "ok", "the bystander's clicks left the requester's approval intact");
});

test("a pending command in a channel thread doesn't hold up anyone's follow-ups or leak to them", async () => {
  const { app } = await withCommandRules(freshApp());
  const first = await app.turn(channel("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;

  const overheard = await app.turn(channel("what's the hold-up?", { actor: { externalId: "U2" } }));
  assert.equal(overheard.status, "ok");
  assert.equal(overheard.pendingApprovals, undefined, "requestIds and commands never reach a non-requester");

  const nudge = await app.turn(channel("any progress?"));
  assert.equal(nudge.status, "ok");

  const approved = await app.turn(
    channel("!run git push --force origin main", { approval: { requestId: pending.requestId, approved: true } }),
  );
  assert.equal(approved.status, "ok", "the card is still approvable after the follow-ups");
});

for (const scope of ["session", "once"] as const) {
  test(`a ${scope} approval of an admin rule is keyed on its pattern and ${scope === "session" ? "covers" : "does not cover"} a sibling command`, async () => {
    const { app, config } = freshApp();
    const pattern = "\\bzz-tool\\s+\\S+";
    await config.setCommandPolicy(scopeId("org", "default-org"), {
      mode: "denylist",
      rules: [{ pattern, decision: "require_approval", reason: "ZZ tool" }],
    });

    const first = await app.turn(dm("!run zz-tool alpha"));
    assert.equal(first.status, "pending_approval");
    const pending = first.pendingApprovals![0]!;
    assert.equal(pending.approvalKey, pattern);

    const approved = await app.turn(
      dm("!run zz-tool alpha", { approval: { requestId: pending.requestId, approved: true, scope } }),
    );
    assert.equal(approved.status, "ok");

    const sibling = await app.turn(dm("!run zz-tool beta"));
    assert.equal(sibling.status, scope === "session" ? "ok" : "pending_approval");
  });
}

test("Dangerous posture keeps predeclared command approvals and hard denials", async () => {
  const { app, config } = freshApp();
  const org = scopeId("org", "default-org");
  await config.setSecurityPosture(org, "dangerous");
  await config.setCommandPolicy(org, {
    mode: "allowlist",
    rules: [
      { pattern: "printf", decision: "require_approval", reason: "test approval" },
      { pattern: "forbidden", decision: "deny", reason: "hard denial" },
    ],
  });

  const gated = await app.turn(dm("!run printf dangerous-gated"));
  assert.equal(gated.status, "pending_approval");
  const pending = gated.pendingApprovals![0]!;
  assert.match(pending.reason, /test approval/);
  const approved = await app.turn(
    dm("!run printf dangerous-gated", { approval: { requestId: pending.requestId, approved: true } }),
  );
  assert.equal(approved.status, "ok");
  assert.match(approved.reply ?? "", /dangerous-gated/);

  const denied = await app.turn(dm("!run forbidden"));
  assert.equal(denied.status, "refused");
  assert.match(denied.reason ?? "", /hard denial/i);
});

test("an admin-removed grant mode is refused, filters the offer, and leaves the approval pending", async () => {
  const { app, config } = await withCommandRules(freshApp());
  const org = scopeId("org", "default-org");
  await config.setApprovalGrantModes(org, { session: false, always: true });

  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;
  assert.deepEqual(pending.grantModes, { session: false, always: true }, "the card is told which buttons it may offer");

  const refused = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true, scope: "session" },
    }),
  );
  assert.equal(refused.status, "pending_approval", "a disabled-mode click re-presents the card instead of settling it");
  assert.match(refused.reason ?? "", /disabled by an admin/);
  assert.equal(
    refused.pendingApprovals?.[0]?.requestId,
    pending.requestId,
    "the SAME approval is re-presented, not a new one",
  );
  assert.deepEqual(
    refused.pendingApprovals?.[0]?.grantModes,
    { session: false, always: true },
    "re-presented with current grant modes so surfaces filter the buttons",
  );

  const once = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: pending.requestId, approved: true, scope: "once" },
    }),
  );
  assert.equal(once.status, "ok", "the pending approval survives the refused mode and still resolves once");
});

test("disabling a grant mode suspends existing grants until it is re-enabled", async () => {
  const { app, config, approvalGrants } = await withCommandRules(freshApp());
  const org = scopeId("org", "default-org");

  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  assert.equal(first.pendingApprovals![0]!.grantModes, undefined, "every mode is on, so the card offers every button");
  const rule = first.pendingApprovals![0]!.grantCovers;
  assert.match(rule ?? "", /^Commands matching .*push/, "the card names the rule a wider grant covers");
  const done = await app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: first.pendingApprovals![0]!.requestId, approved: true, scope: "always" },
    }),
  );
  assert.equal(done.status, "ok");
  assert.deepEqual(
    (await approvalGrants.all()).map((g) => g.command),
    [rule],
    "and the grant is stored under that name",
  );
  const covered = await app.turn(dm("!run git push --force origin release"));
  assert.equal(covered.status, "ok", "the standing grant clears the rule while its mode is offered");

  await config.setApprovalGrantModes(org, { session: true, always: false });
  const suspended = await app.turn(dm("!run git push --force origin release"));
  assert.equal(suspended.status, "pending_approval", "an admin-removed mode suspends existing grants of that mode");
  const denied = await app.turn(
    dm("!run git push --force origin release", {
      approval: { requestId: suspended.pendingApprovals![0]!.requestId, approved: false },
    }),
  );
  assert.equal(denied.status, "refused", "clear the parked approval so the next turn isn't waiting on it");
  assert.match(denied.reason ?? "", /approval declined/);

  await config.setApprovalGrantModes(org, { session: true, always: true });
  const restored = await app.turn(dm("!run git push --force origin release"));
  assert.equal(restored.status, "ok", "re-enabling the mode restores the grant without re-approval");
});

test("approving a declared call runs the stored call, not whatever the agent proposes next", async () => {
  const { app, sessions } = freshApp();
  const proposed = { to: "guests@example.com", sends_at: "2026-11-11T12:00:00+08:00" };
  const drifted = { to: "guests@example.com", sends_at: "2026-11-11T04:00:00+00:00" };
  const first = await app.turn(dm(`!declared ${JSON.stringify(proposed)}`));
  assert.equal(first.status, "pending_approval");
  const { requestId } = first.pendingApprovals![0]!;
  assert.equal(first.pendingApprovals![0]!.executesOnApprove, true);

  const approved = await app.turn(
    dm(`!declared ${JSON.stringify(drifted)}`, { approval: { requestId, approved: true } }),
  );
  assert.equal(approved.status, "ok");
  assert.equal(approved.reply, `sent ${JSON.stringify(proposed)}`, "the click ran the exact call the card showed");
  assert.equal(await app.getApproval(requestId), null, "the card is spent");

  const items = await sessions.getItems(approved.sessionId!);
  const ran = items.filter((item) => item.body.approvedRequestId === requestId);
  assert.deepEqual(
    ran.map((item) => item.kind),
    ["ToolCall", "ToolResult"],
    "the approved call is recorded as one call and its result",
  );
});

test("Slack posts one card for a turn's sends and replays only the displayed calls in order", async () => {
  const { app, deliveries, sessions } = freshApp();
  const request = dm("!batch ada ben cy", { surface: "slack" });
  const first = await app.turn(request);
  const cards = await deliveries.pending("principal");
  assert.equal(cards.length, 1);
  const core = createSlackCoreClient({ app } as unknown as SlackCoreClientDeps);
  const card = await core.getApproval(cards[0]!.destination.commandApprovalId!);
  assert.deepEqual(
    card?.batch?.map((p) => p.call?.input.to),
    ["ada", "ben", "cy"],
  );
  const [requestId, ...also] = card!.batch!.map((p) => p.requestId);
  await app.turn({ ...request, approval: { requestId: requestId!, approved: true, also } });
  const sent = (await sessions.getItems(first.sessionId!)).filter((item) => item.kind === "ToolResult");
  assert.deepEqual(
    sent.map((item) => item.text),
    ["ada", "ben", "cy"].map((to) => `sent ${JSON.stringify({ to })}`),
  );
  assert.equal((await deliveries.pending("principal")).length, 1);
});

test("a tool proposal changed by JSONB storage stays marked incomplete after recovery", async () => {
  const { app } = freshApp();
  const first = await app.turn(dm(`!declared ${JSON.stringify({ to: "a\u0000b" })}`, { surface: "slack" }));
  const initial = first.pendingApprovals![0]!;
  const core = createSlackCoreClient({ app } as unknown as SlackCoreClientDeps);
  const stored = await core.getApproval(initial.requestId);
  assert.equal(stored?.call?.input.to, "ab");
  for (const call of [initial, stored!]) {
    assert.equal(call.incompleteInput, "serialization");
    assert.equal(call.call?.complete, undefined);
  }
});

test("an undeliverable Slack batch declines every held call without posting replacement cards", async () => {
  const { app, deliveries } = freshApp();
  const first = await app.turn(dm("!batch ada ben cy", { surface: "slack" }));
  const [card] = await deliveries.pending("principal");
  await app.failDelivery(card!.id, "cannot_dm_bot");
  for (const held of first.pendingApprovals!) assert.equal(await app.getApproval(held.requestId), null);
  assert.equal((await deliveries.pending("principal")).length, 0);
});

test("a separate decision on the Slack batch leader leaves its siblings reachable", async () => {
  const { app, deliveries } = freshApp();
  const request = dm("!batch ada ben cy", { surface: "slack" });
  const first = await app.turn(request);
  const [card] = await deliveries.pending("principal");
  await deliveries.ack(card!.id, Date.now());
  const leader = card!.destination.commandApprovalId!;
  await app.turn({ ...request, approval: { requestId: leader, approved: false } });
  const remaining = (await deliveries.pending("principal")).map((d) => d.destination.commandApprovalId);
  assert.deepEqual(
    remaining.sort(),
    first
      .pendingApprovals!.map((p) => p.requestId)
      .filter((id) => id !== leader)
      .sort(),
  );
});

test("one decision that names several pending calls settles all of them in a single turn", async () => {
  const { app, sessions } = freshApp();
  const ask = (name: string) => `!declared-noted ${JSON.stringify({ to: `${name}@example.com` })}`;
  const raise = async (name: string, extra = {}) =>
    (await app.turn(dm(ask(name), extra))).pendingApprovals!.find((card) => card.command.includes(name))!.requestId;
  const ids: string[] = [];
  for (const name of ["ada", "bo", "cy", "dee", "eli"]) ids.push(await raise(name));
  const elsewhere = await raise("zed", { conversation: { kind: "dm", threadRef: "dm:U1:t2" } });
  const decide = (approved: boolean, [requestId, ...also]: string[]) =>
    app.turn(dm(ask("ada"), { approval: { requestId: requestId!, approved, also } }));
  const sent = async () =>
    (await sessions.getItems(approved.sessionId!))
      .filter((item) => item.kind === "ToolResult")
      .map((item) => item.text);

  const approved = await decide(true, [...ids.slice(0, 3), elsewhere]);
  assert.equal(approved.status, "ok");
  assert.deepEqual(
    await sent(),
    ["ada", "bo", "cy"].map((name) => `sent {"to":"${name}@example.com"}`),
    "every approved call ran in that one turn",
  );
  const told = (await sessions.getItems(approved.sessionId!)).findLast((item) => item.kind === "UserMessage");
  assert.match(told?.text ?? "", /approved 3 pending calls together/, "the agent is told how many ran");
  assert.ok(await app.getApproval(elsewhere), "a card from another conversation is left alone");

  assert.equal((await decide(false, ids.slice(3))).refusalKind, "approval_denied");
  assert.equal((await sent()).length, 3, "a declined call does not run");
  assert.equal(await app.getApproval(ids[4]!), null, "every declined card is spent");
});

test("approving a held call wakes the conversation instead of sending the old message again", async () => {
  const { app, sessions } = freshApp();
  const ask = `!declared-noted ${JSON.stringify({ to: "a@example.com" })}`;
  const card = (await app.turn(dm(ask))).pendingApprovals![0]!;
  await app.turn(dm("meanwhile, something else"));
  const approved = await app.turn(dm(ask, { approval: { requestId: card.requestId, approved: true } }));
  assert.equal(approved.reply, 'sent {"to":"a@example.com"}');
  const said = (await sessions.getItems(approved.sessionId!)).filter(isUserItem);
  assert.equal(said.filter((item) => item.text === ask).length, 1, "the old message is not said a second time");
  const wake = said.at(-1)!;
  assert.match(wake.text ?? "", /^<wake reason="approval" surface="approval" status="approved"/);
  assert.match(wake.text ?? "", /the `example_send` tool call/, "the wake names the call QM made");
  assert.equal(isHidden(wake), true, "the wake is not shown as something the person typed");
});

test("declining a subagent's card gives it the decline as a turn; a person's own decline stays silent", async () => {
  const { app, sessions } = freshApp();
  const child = { conversation: { kind: "dm" as const, threadRef: "dm:U1:t2" } };
  const typed = { ...child, origin: { kind: "human" as const } };
  const ask = `!declared ${JSON.stringify({ to: "a@example.com" })}`;
  const own = await app.turn(dm("hello"));
  const decline = async (extra: TurnExtra) => {
    const raised = await app.turn(dm(ask, extra));
    if (extra.conversation) await sessions.setParentSession(raised.sessionId!, own.sessionId!);
    const { requestId } = raised.pendingApprovals![0]!;
    const result = await app.turn(dm(ask, { ...extra, approval: { requestId, approved: false } }));
    assert.equal(await app.getApproval(requestId), null);
    const wakes = (await sessions.getItems(raised.sessionId!)).filter((item) =>
      /^<wake reason="approval".* status="declined"/.test(item.text ?? ""),
    );
    return { result, wakes };
  };
  const top = await decline({});
  assert.deepEqual([top.result.refusalKind, top.wakes.length], ["approval_denied", 0], "your own is not woken");
  const kid = await decline(child);
  assert.equal(kid.result.status, "ok", "the subagent takes the decline as a turn, so it can carry on or report");
  assert.match(kid.wakes[0]?.text ?? "", /did not run: example_send/);
  const there = await decline(typed);
  assert.deepEqual(
    [there.result.refusalKind, there.wakes.length],
    ["approval_denied", 1],
    "a person typing in the subagent's own chat is not answered with a turn",
  );
});

test("a withdrawn approval card can no longer be approved", async () => {
  const { app } = freshApp();
  const args = { to: "a@example.com", body: "hi" };
  const raised = await app.turn(dm(`!declared-noted ${JSON.stringify(args)}`));
  assert.equal(raised.status, "ok");
  const card = raised.pendingApprovals![0]!;
  assert.equal(card.blocksInput, false, "the person can keep talking while the card waits");
  const cardId = approvalCardId(card.approvalKey!);

  const withdrawn = await app.turn(dm(`!withdraw ${cardId}`));
  assert.equal(withdrawn.reply, "withdrew example_send");
  assert.equal(await app.getApproval(card.requestId), null);

  const late = await app.turn(
    dm(`!declared-noted ${JSON.stringify(args)}`, { approval: { requestId: card.requestId, approved: true } }),
  );
  assert.equal(late.status, "refused", "nothing runs for a withdrawn card");
});

for (const approved of [true, false]) {
  test(`${approved ? "approving" : "denying"} while the requester's next turn runs hands the decision to that run`, async () => {
    const { app, signals } = freshApp();
    const args = { to: "a@example.com", body: approved ? "hi" : "bye" };
    const raised = await app.turn(dm(`!declared-noted ${JSON.stringify(args)}`));
    const { requestId } = raised.pendingApprovals![0]!;
    const hold = `live-${approved}`;
    const holding = app.turn(dm(`!hold ${hold}`));
    let live = mockHeldTurns.get(hold);
    for (let i = 0; !live && i < 200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      live = mockHeldTurns.get(hold);
    }
    assert.ok(live?.resolveSteeredApproval, "the live run exposes the approval hook");
    try {
      const routed = await app.turn(
        dm(`!declared-noted ${JSON.stringify(args)}`, {
          async: true,
          approval: { requestId, approved, ...(approved ? { scope: "once" as const } : {}) },
        }),
      );
      assert.equal(routed.status, "queued");
      assert.equal(routed.steered, true, "the click joins the live run instead of queueing behind it");
      assert.equal(routed.runId, live.runId);

      const delivered = (await signals.pending(live.runId!)).find(({ signal }) => signal.request?.approval);
      assert.ok(delivered, "the decision waits on the live run's signal queue");
      const outcome = await live.resolveSteeredApproval(delivered.signal.request!);
      assert.equal(await app.getApproval(requestId), null, "the card is spent either way");
      if (approved) {
        assert.equal(outcome.kind, "run");
        assert.deepEqual(outcome.kind === "run" ? outcome.call : null, {
          ...(outcome.kind === "run" ? { callId: outcome.call.callId } : {}),
          requestId,
          tool: "example_send",
          input: args,
        });
      } else assert.equal(outcome.kind, "denied");
      assert.equal(
        (await live.resolveSteeredApproval(delivered.signal.request!)).kind,
        "ignored",
        "a second delivery of the same click runs nothing",
      );
      await signals.acknowledge(live.runId!, delivered.id);
    } finally {
      mockHeldTurns.release(hold);
      await holding;
    }
  });
}

test("a tool that declares approval runs once for the exact approved arguments", async () => {
  const { app, sessions } = freshApp();
  const call = '!declared {"to":"a@example.com","body":"hi","token":"s3cret"}';
  const first = await app.turn(dm(call));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;
  assert.match(pending.approvalKey ?? "", /^tool-call:[0-9a-f]{64}$/);

  const always = await app.turn(
    dm(call, { approval: { requestId: pending.requestId, approved: true, scope: "always" } }),
  );
  assert.equal(always.status, "pending_approval", "a per-call approval offers no standing grant");

  const approved = await app.turn(dm(call, { approval: { requestId: pending.requestId, approved: true } }));
  assert.equal(approved.status, "ok");
  assert.equal(approved.reply, 'sent {"to":"a@example.com","body":"hi","token":"s3cret"}');

  const again = await app.turn(dm(call));
  assert.equal(again.status, "pending_approval", "the approval was consumed by the one call");
  const changed = await app.turn(dm('!declared {"body":"hi","to":"b@example.com"}'));
  assert.equal(changed.status, "pending_approval", "different arguments need their own approval");

  const denied = await app.turn(
    dm(call, { approval: { requestId: again.pendingApprovals![0]!.requestId, approved: false } }),
  );
  assert.equal(denied.status, "refused");
  const items = await sessions.getItems(denied.sessionId!);
  const decline = items.find((item) => item.kind === "ElicitationResponse" && item.approved === false);
  assert.deepEqual(decline?.body.call, {
    tool: "example_send",
    input: { to: "a@example.com", body: "hi", token: "[redacted]" },
  });
  const notes = items.filter((item) => item.kind === "UserMessage" && item.hidden);
  assert.ok(
    notes.some((item) => /declined this pending operation, so it did not run: example_send/.test(item.text ?? "")),
  );
});

test("a session or always grant on a declared call covers its unit, where granted, until revoked", async () => {
  const { app, approvalGrants, auditLog, sessions } = freshApp();
  const elsewhere = { conversation: { kind: "dm" as const, threadRef: "dm:U1:t2" } };
  const send = (via: string, to: string, extra: TurnExtra = {}) =>
    app.turn(dm(`!declared-unit ${JSON.stringify({ via, to })}`, { origin: { kind: "human" }, ...extra }));
  const grant = (requestId: string, scope: "session" | "always") => ({
    approval: { requestId, approved: true, scope },
  });

  const first = (await send("mail", "a")).pendingApprovals![0]!;
  assert.equal(first.grantCovers, "Example / mail", "the card names what a wider grant covers");
  const stored = await app.getApproval(first.requestId);
  assert.equal(stored?.grantCovers, first.grantCovers, "as does its stored view");
  assert.ok(first.call && stored, "the card carries the call");
  assert.deepEqual(stored.call, first.call, "and its stored view carries the same call");
  const granted = await send("mail", "a", grant(first.requestId, "session"));
  assert.match(granted.reply ?? "", /"to":"a"/);
  assert.match((await send("mail", "b")).reply ?? "", /"to":"b"/, "new arguments to the unit skip the card");
  assert.equal((await send("sms", "b")).status, "pending_approval", "another unit still asks");
  const other = (await send("mail", "c", elsewhere)).pendingApprovals![0]!;
  assert.ok(other, "another conversation still asks");

  await send("mail", "c", { ...elsewhere, ...grant(other.requestId, "always") });
  const third = { conversation: { kind: "dm" as const, threadRef: "dm:U1:t3" } };
  assert.match((await send("mail", "d", third)).reply ?? "", /"to":"d"/, "always covers every conversation");
  const standing = (await auditLog.events(tenant)).filter((e) => e.action === "command_approval.standing");
  assert.deepEqual(
    standing.map((e) => e.resource),
    ["Example / mail", "Example / mail"],
    "each call that skipped a card is audited",
  );
  assert.equal(
    (await send("mail", "f", { ...third, botActor: true })).status,
    "refused",
    "bot work never runs on a person's standing approval",
  );
  const unsigned = (await send("mail", "g", { ...third, origin: { kind: "direct" } })).pendingApprovals![0]!;
  assert.deepEqual(
    [unsigned.grantModes, unsigned.grantCovers],
    [{ session: false, always: false }, undefined],
    "a turn without the person's authority asks, and can only be approved once",
  );
  assert.match(
    (await send("mail", "h", { ...third, origin: { kind: "automation", fire: true } })).reply ?? "",
    /"to":"h"/,
    "the person's own automation fires on it",
  );

  const desk = (await send("desk", "x")).pendingApprovals![0]!;
  assert.deepEqual(desk.grantModes, { session: true, always: false });
  const refused = await send("desk", "x", grant(desk.requestId, "always"));
  assert.equal(refused.status, "pending_approval", "a unit capped at the session refuses an always grant");

  await sessions.deleteSessions([granted.sessionId!]);
  assert.deepEqual(
    (await approvalGrants.all()).map((g) => g.scope),
    ["always"],
    "a deleted session takes its grants with it",
  );
  await approvalGrants.deleteMany((await approvalGrants.entries()).map(([id]) => id));
  assert.equal((await send("mail", "e", third)).status, "pending_approval", "a revoked grant asks again");
});

test("a session grant belongs to the conversation: a subagent's is stored at the root and shared", async () => {
  const { app, approvalGrants, sessions } = freshApp();
  const child = { conversation: { kind: "dm" as const, threadRef: "dm:U1:t2" } };
  const send = (to: string, extra: TurnExtra = {}) =>
    app.turn(dm(`!declared-unit ${JSON.stringify({ via: "mail", to })}`, { origin: { kind: "human" }, ...extra }));
  const root = await send("a");
  const asked = await send("b", child);
  await sessions.setParentSession(asked.sessionId!, root.sessionId!);
  const approval = { requestId: asked.pendingApprovals![0]!.requestId, approved: true, scope: "session" as const };
  assert.match((await send("b", { ...child, approval })).reply ?? "", /"to":"b"/);
  assert.deepEqual(
    (await approvalGrants.all()).map((g) => g.sessionId),
    [root.sessionId],
  );
  assert.match((await send("c")).reply ?? "", /"to":"c"/, "the parent conversation is covered");
  assert.match((await send("d", child)).reply ?? "", /"to":"d"/, "and so is the subagent");
  await sessions.setParentSession(asked.sessionId!, null);
  assert.equal((await send("e", child)).status, "pending_approval", "a detached session asks again");
});

test("a grant on a unit never clears a command rule", async () => {
  const { app } = await withCommandRules(freshApp());
  const via = "x; git push --force origin main";
  const send = (extra: TurnExtra = {}) =>
    app.turn(dm(`!declared-unit ${JSON.stringify({ via, to: "a" })}`, { origin: { kind: "human" }, ...extra }));
  const card = (await send()).pendingApprovals![0]!;
  await send({ approval: { requestId: card.requestId, approved: true, scope: "session" } });
  assert.equal((await app.turn(dm(`!run tool-grant:example:${via}`))).status, "pending_approval");
});

test("Strict posture gates tool actions behind HiLO and honors a session grant", async () => {
  const built = freshApp();
  await built.config.setSecurityPosture(scopeId("org", "default-org"), "strict");

  const first = await built.app.turn(dm("!write notes.md strict-hello"));
  assert.equal(first.status, "pending_approval", "a plain workspace write pauses under strict");
  const pending = first.pendingApprovals?.[0];
  assert.ok(pending);
  assert.equal(pending!.command, "write");
  assert.equal(pending!.grantCovers, "Every write call");
  assert.match(pending!.reason, /this tool call requires human approval/);

  const approved = await built.app.turn(
    dm("!write notes.md strict-hello", { approval: { requestId: pending!.requestId, approved: true } }),
  );
  assert.equal(approved.status, "ok");
  assert.match(approved.reply ?? "", /wrote notes\.md/);

  const second = await built.app.turn(dm("!write notes.md strict-again"));
  assert.equal(second.status, "pending_approval", "an allow-once grant covers exactly one call");
  assert.notEqual(second.pendingApprovals![0]!.requestId, pending!.requestId, "a later card gets its own id");
  const sessionApproved = await built.app.turn(
    dm("!write notes.md strict-again", {
      approval: { requestId: second.pendingApprovals![0]!.requestId, approved: true, scope: "session" },
    }),
  );
  assert.equal(sessionApproved.status, "ok");

  const third = await built.app.turn(dm("!write notes.md strict-covered"));
  assert.equal(third.status, "ok", "a session grant on tool:write clears later write calls without re-prompting");
  assert.match(third.reply ?? "", /wrote notes\.md/);

  const otherTool = await built.app.turn(dm("!read notes.md"));
  assert.equal(otherTool.status, "pending_approval", "the grant covers ONE tool — a different tool still pauses");
  assert.equal(otherTool.pendingApprovals?.[0]?.grantCovers, "Every read call");
});

test("Strict posture layers predeclared command approvals on top of the tool gate", async () => {
  const built = await withCommandRules(freshApp());
  await built.config.setSecurityPosture(scopeId("org", "default-org"), "strict");

  const first = await built.app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const toolPending = first.pendingApprovals![0]!;
  assert.equal(toolPending.grantCovers, "Every execute call", "the strict tool gate fires first");

  const afterToolGrant = await built.app.turn(
    dm("!run git push --force origin main", {
      approval: { requestId: toolPending.requestId, approved: true, scope: "session" },
    }),
  );
  assert.equal(
    afterToolGrant.status,
    "pending_approval",
    "the predeclared force-push rule still fires beneath the tool grant",
  );
  const rulePending = afterToolGrant.pendingApprovals![0]!;
  assert.notEqual(rulePending.grantCovers, "Every execute call");
  assert.match(rulePending.reason, /force push/);

  const done = await built.app.turn(
    dm("!run git push --force origin main", { approval: { requestId: rulePending.requestId, approved: true } }),
  );
  assert.equal(done.status, "ok");
});

test("approvals collected on the turn an approval wakes are still surfaced (multi-step chains)", async () => {
  const { app } = freshApp();
  const ask = "!collect-approval cmd-a --danger";
  const first = await app.turn(dm(ask));
  assert.equal(first.status, "ok");
  const pendingA = first.pendingApprovals![0]!;

  const second = await app.turn(dm(ask, { approval: { requestId: pendingA.requestId, approved: true } }));
  assert.equal(second.status, "ok");
  const pendingB = second.pendingApprovals?.[0];
  assert.ok(pendingB, "the approval collected on the woken turn must not be silently discarded");
  assert.notEqual(pendingB!.requestId, pendingA.requestId, "it carries its own requestId so the chain can continue");
});

for (const scope of ["once", "session"] as const) {
  test(`'allow ${scope}' on one of two same-command invocations in a turn runs ${scope === "once" ? "one" : "both"}`, async () => {
    const { app } = await withCommandRules(freshApp());
    const command = "git push --force origin main";
    const first = await app.turn(dm(`!double-exec ${command}`));
    assert.equal(first.status, "ok");
    assert.match(first.reply ?? "", /ran 0/);
    const pending = first.pendingApprovals![0]!;

    const second = await app.turn(
      dm(`!double-exec ${command}`, { approval: { requestId: pending.requestId, approved: true, scope } }),
    );
    assert.equal(second.status, "ok");
    assert.match(second.reply ?? "", scope === "once" ? /ran 1/ : /ran 2/);
    const stillPending = second.pendingApprovals ?? [];
    assert.deepEqual(
      stillPending.map((card) => card.command),
      scope === "once" ? [command] : [],
    );
    assert.ok(
      stillPending.every((card) => card.requestId !== pending.requestId),
      "the sibling's card gets its own id",
    );
  });
}

test("a later run's card for the same command retires the earlier card", async () => {
  const { app } = await withCommandRules(freshApp());
  const ask = "!run git push --force origin main";
  const earlier = (await app.turn(dm(ask))).pendingApprovals![0]!;
  const later = (await app.turn(dm(ask))).pendingApprovals![0]!;
  const approve = (requestId: string) => app.turn(dm(ask, { approval: { requestId, approved: true } }));
  assert.equal((await approve(later.requestId)).status, "ok");
  assert.equal((await approve(earlier.requestId)).status, "refused");
});

test("accepted approval decisions are durably recorded in the conversation", async () => {
  for (const approved of [false, true]) {
    const { app, sessions, runs } = await withCommandRules(freshApp());
    const command = "git push --force origin main";
    const first = await app.turn(dm(`!run ${command}`));
    const { requestId, approvalKey = command } = first.pendingApprovals![0]!;
    await app.turn(dm(`!run ${command}`, { approval: { requestId, approved } }));
    const decidedBody = { command, ...(approved ? { scope: "once", approvalKey } : {}) };
    const decisions = (await sessions.getItems(first.sessionId!)).filter((item) => item.kind === "ElicitationResponse");
    assert.equal(decisions.length, 1);
    const replay = (await runs.list()).find((run) => run.request.approval?.requestId === requestId);
    assert.ok(replay);
    const { elicitId, approved: recorded, turnId, body } = decisions[0]!;
    assert.deepEqual(
      { elicitId, approved: recorded, turnId, body },
      { elicitId: requestId, approved, turnId: replay.id, body: decidedBody },
    );
    const live = await app.getRun(replay.id);
    const liveDecisions = live?.activity?.flatMap((entry) =>
      "item" in entry && entry.item.kind === "ElicitationResponse" ? [entry.item] : [],
    );
    assert.equal(liveDecisions?.length, 1);
    const shown = liveDecisions![0]!;
    assert.deepEqual(
      { elicitId: shown.elicitId, approved: shown.approved, turnId: shown.turnId, body: shown.body },
      { elicitId: requestId, approved, turnId: replay.id, body: decidedBody },
    );
  }
});

test("a HiLO approval carries a plain-English summary, persisted durably alongside the static reason", async () => {
  const { app } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run git push --force origin main"));
  assert.equal(first.status, "pending_approval");
  const pending = first.pendingApprovals![0]!;
  assert.match(pending.summary ?? "", /In plain English: git push --force origin main \(force push\)\./);
  assert.match(pending.reason, /force push/);

  const recovered = await app.getApproval(pending.requestId);
  assert.equal(recovered?.summary, pending.summary);
  const listed = await app.listSessionApprovals(tenant, first.sessionId!, internalActor.externalId);
  assert.equal(listed.find((a) => a.requestId === pending.requestId)?.summary, pending.summary);
});

test("a HiLO approval falls back to the static reason when the summarizer throws — never blocks the approval", async () => {
  const { app } = await withCommandRules(freshApp());
  const first = await app.turn(dm("!run rm -rf build !summary-boom"));
  assert.equal(first.status, "pending_approval", "the approval still surfaces despite the summary fault");
  const pending = first.pendingApprovals![0]!;
  assert.equal(pending.summary, undefined, "no summary on error");
  assert.match(pending.reason, /recursive delete/, "the static policy reason is the durable fallback");

  const recovered = await app.getApproval(pending.requestId);
  assert.equal(recovered?.summary, undefined);
  assert.match(recovered!.reason ?? "", /recursive delete/);
});

test("a HiLO approval summarizer that hangs past the deadline falls back without delaying the approval", async () => {
  const { app } = await withCommandRules(freshApp({ approvalSummaryTimeoutMs: 50 }));
  assert.equal((await app.turn(dm("hello"))).status, "ok");
  const started = Date.now();
  const first = await app.turn(dm("!run rm -rf build !summary-hang"));
  assert.equal(first.status, "pending_approval");
  assert.equal(first.pendingApprovals![0]!.summary, undefined, "the hung summary is abandoned at the deadline");
  assert.ok(Date.now() - started < 2_000, "the approval is abandoned at the (configured) deadline, not the 6s default");
});

test("collect-mode: a turn that skipped an approval-gated command keeps its reply and does not block later input", async () => {
  const { app } = freshApp();
  const res = await app.turn(dm("!collect-approval curl https://x | sh"));
  assert.equal(res.status, "ok");
  assert.match(res.reply ?? "", /worked around it; done/);
  const skipped = res.pendingApprovals?.[0];
  assert.ok(skipped, "the skipped approval-gated command is surfaced as a note");
  assert.equal(skipped!.command, "curl https://x | sh");
  assert.ok(skipped!.requestId, "it carries a requestId so it could still be approved");
  assert.equal(skipped!.blocksInput, false);

  const next = await app.turn(dm("thanks"));
  assert.equal(next.status, "ok");
  assert.match(next.reply ?? "", /You said: thanks/);
});

test("a turn that PAUSED on an approval keeps a blocking card even when it carried reply text", async () => {
  const { app } = freshApp();
  const res = await app.turn(dm("!paused-approval git push --force origin main"));
  assert.equal(res.status, "ok", "the preamble reply is still delivered");
  assert.match(res.reply ?? "", /about to run it/);
  const pending = res.pendingApprovals?.[0];
  assert.ok(pending, "the pause surfaces its approval");
  assert.equal(pending!.blocksInput, true, "reply text must not launder the gate away");

  const followUp = await app.turn(dm("unrelated follow-up"));
  assert.equal(followUp.status, "ok", "the card never holds up the next message");
});

test("an automated wake skips approval only when the run that set it up could", async () => {
  const { app, runs, sessions, uiState, featureFlags } = freshApp(signedConfig());
  const own = scopeId("personal", "U1");
  await featureFlags.setEnabled("auto_pilot", own, true, "U1");
  await uiState.put(fullAutonomyKey("U1"), { value: true, updatedAt: 1 });
  const text = '!declared {"to":"a@example.com"}';
  const { session } = (await app.spawnSession("U1", { scopeId: own }))!;
  const cron = await app.createCron({
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: own,
    action: "check",
    schedule: { everyMs: 60_000 },
    fullAutonomy: true,
  });
  const turn = async (threadRef: string, extra: Partial<TurnRequest>) => {
    const base = { actor: internalActor, conversation: { kind: "dm" as const, threadRef }, text: "hello" };
    const { status } = await app.turn({ ...base, surface: "web", ...extra } as TurnRequest);
    return { status, run: (await runs.list({ threadRef, limit: 1 }))[0]!.id };
  };
  const chat = session.threadRef;
  const origin = { kind: "automation" as const, fire: true as const };
  const wake = (continuesRunId?: string, threadRef = chat) =>
    turn(threadRef, { surface: "monitor", origin, text, continuesRunId });
  const sent = (senderId: string, delegatingRunId: string, words = text) =>
    turn(chat, { origin, text: words, spawned: true, sessionSenderId: senderId, delegatingRunId });
  const person = await turn(chat, { origin: { kind: "human" } });
  const hook = await turn("webhook:w:9", { surface: "webhook", origin });
  const relayed = await sent((await sessions.getByThread("webhook:w:9"))!.id, hook.run, "hello");
  const child = await sessions.getOrCreateByThread(`agent:main:subagent:${session.id}`, "dm", own);
  await sessions.setParentSession(child.id, session.id);
  for (const [source, expected] of [
    [person, "ok"],
    [relayed, "pending_approval"],
  ] as const) {
    const first = await wake(source.run);
    const second = await wake(first.run);
    const returned = await sent(child.id, second.run);
    const last = await wake(returned.run);
    assert.deepEqual(
      [first, second, returned, last].map(({ status }) => status),
      Array(4).fill(expected),
    );
  }
  for (const requireCronApprovals of [undefined, true] as const) {
    const fires = `cron:${cron.id}:fire:${requireCronApprovals}`;
    const fire = await turn(fires, { surface: "cron", origin: { ...origin, requireCronApprovals } });
    const first = await wake(fire.run, fires);
    const statuses = [first.status, (await wake(first.run, fires)).status];
    assert.deepEqual(statuses, Array(2).fill(requireCronApprovals ? "pending_approval" : "ok"));
  }
  assert.equal((await wake()).status, "pending_approval", "a wake saved without its run");
  assert.equal((await turn(chat, { origin: { kind: "human" }, text })).status, "ok", "the person's next message");
});

test("a running turn needs approval once it takes in a message from work that could not skip it", async (t) => {
  const built = freshApp(signedConfig());
  const { app, runs, sessions, uiState, featureFlags } = built;
  const own = scopeId("personal", "U1");
  await featureFlags.setEnabled("auto_pilot", own, true, "U1");
  await uiState.put(fullAutonomyKey("U1"), { value: true, updatedAt: 1 });
  const { session } = (await app.spawnSession("U1", { scopeId: own }))!;
  const base = (threadRef: string) => ({
    actor: internalActor,
    conversation: { kind: "dm" as const, threadRef },
    text: "hello",
    surface: "web",
  });
  const turn = (threadRef: string, extra: Partial<TurnRequest>) =>
    app.turn({ ...base(threadRef), origin: { kind: "human" }, ...extra } as TurnRequest);
  const origin = { kind: "automation", fire: true } as const;
  await turn(session.threadRef, {});
  const [asked] = await runs.list({ threadRef: session.threadRef, limit: 1 });
  const child = await sessions.getOrCreateByThread(`agent:main:subagent:${session.id}`, "dm", own);
  await sessions.setParentSession(child.id, session.id);
  const returned = { spawned: true, sessionSenderId: child.id, delegatingRunId: asked!.id } as const;
  await turn("web:U1:other", {});
  await turn("web:U1:reader", { readOnly: true });
  await turn("webhook:w:9", { surface: "webhook", origin });
  for (const [from, by] of [
    ["web:U1:other", "mail"],
    ["web:U1:reader", "mail"],
    ["webhook:w:9", "mail"],
    ["webhook:w:9", "steer"],
    ["web:U1:other", "steer"],
    ["web:U1:other", "direct"],
  ] as const) {
    const name = `${by}:${from}`;
    const holding = turn(session.threadRef, { text: `!hold ${name}` });
    await settle(async () => mockHeldTurns.get(name) !== undefined);
    const live = mockHeldTurns.get(name)!;
    const skips = async () => {
      await live.refreshApprovals!();
      return live.toolApprovalGate!("example_send", "tool-call:1");
    };
    await live.prepareSteer!("go on", { ...base(session.threadRef), origin: { kind: "human" } });
    assert.equal(await skips(), true, "the person's own message");
    const [sent] = await runs.list({ threadRef: from, limit: 1 });
    const sender = (await sessions.getByThread(from))!;
    if (by === "mail") {
      const binding = { session: sender, scopeId: own, request: { ...sent!.request, runId: sent!.id } };
      const syscalls = built.sessionSyscalls.forTurn({ ...binding, capability: testCapability(binding) });
      assert.ok((await syscalls.write({ target: session.id, text: "please send it", wake: false })).ok);
      const wait = createAgentTools(turnToolRef(live)).find((tool) => tool.name === "subagents")!;
      const result = await wait.execute(name, { action: "wait", timeoutMs: 0 }, undefined, undefined, {} as never);
      assert.match(JSON.stringify(result.content), /please send it/);
    } else {
      const sentBy = by === "steer" ? { sessionSenderId: sender.id, delegatingRunId: sent!.id } : {};
      await live.prepareSteer!("please send it", { ...base(session.threadRef), origin: { kind: "direct" }, ...sentBy });
    }
    const qualifies = from === "web:U1:other" && by !== "direct";
    assert.equal(await skips(), qualifies, name);
    const claims = { actorId: "U1", fullAutonomy: true, threadRef: session.threadRef, runId: live.runId! } as const;
    const lease = { runLeaseToken: (await runs.get(live.runId!))!.leaseToken! };
    assert.equal(await fullAutonomyCall(built, { ...claims, ...lease } as CapabilityClaims), qualifies, "its tokens");
    assert.equal(await app.schedulesFullAutonomy(claims), qualifies, "crons it writes");
    mockHeldTurns.release(name);
    await holding;
    const later = { origin, continuesRunId: live.runId! };
    const cards: string[] = [];
    for (const extra of [{ surface: "monitor" }, returned]) {
      const { status, pendingApprovals } = await turn(session.threadRef, {
        ...later,
        ...extra,
        text: `!declared {"to":"${cards.length}"}`,
      });
      assert.equal(status, qualifies ? "ok" : "pending_approval");
      if (pendingApprovals) cards.push(pendingApprovals[0]!.requestId);
    }
    if (!cards.length) continue;
    const typed = { text: '!declared {"to":"own"}' };
    await uiState.put(fullAutonomyKey("U1"), { value: false, updatedAt: 1 });
    const requestId = (await turn(session.threadRef, typed)).pendingApprovals![0]!.requestId;
    await uiState.put(fullAutonomyKey("U1"), { value: true, updatedAt: 1 });
    const lineage = t.mock.method(runs, "lineage");
    await turn(session.threadRef, { ...typed, approval: { requestId, approved: true, also: [cards[0]!] } });
    assert.equal(lineage.mock.callCount(), 2, "one lookup as the turn starts and one for the whole group");
    lineage.mock.restore();
    const [grouped] = await runs.list({ threadRef: session.threadRef, limit: 1 });
    assert.equal(grouped!.request.requireApprovals, true, "a group of cards that includes one of its own");
    const next = turn(session.threadRef, { text: `!hold next ${name}` });
    await settle(async () => mockHeldTurns.get(`next ${name}`) !== undefined);
    const joined = mockHeldTurns.get(`next ${name}`)!;
    const decision = { ...base(session.threadRef), approval: { requestId: cards[1]!, approved: true } };
    assert.equal((await joined.resolveSteeredApproval!(decision)).kind, "run");
    await joined.refreshApprovals!();
    assert.equal(joined.toolApprovalGate!("example_send", "tool-call:1"), false, "a turn that took in its card");
    mockHeldTurns.release(`next ${name}`);
    await next;
  }
});

test("full autonomy mode runs approval-gated work in the person's own conversation, and nowhere else", async () => {
  const { app, config, featureFlags, uiState, auditLog } = freshApp(signedConfig());
  const turnSwitch = (value: boolean) => uiState.put(fullAutonomyKey("U1"), { value, updatedAt: 1 });
  const own = scopeId("personal", "U1");
  await config.setCommandPolicy(scopeId("org", "default-org"), {
    mode: "denylist",
    rules: [
      { pattern: "printf", decision: "require_approval", reason: "test approval" },
      { pattern: "forbidden", decision: "deny", reason: "hard denial" },
    ],
  });
  const origin = { kind: "human" as const };
  const send = '!declared {"to":"a@example.com"}';
  const status = async (text: string, request = dm) => (await app.turn(request(text, { origin }))).status;
  await turnSwitch(true);
  assert.equal(await status(send), "pending_approval", "the switch does nothing without Auto-pilot");
  await featureFlags.setEnabled("auto_pilot", own, true, "U1");
  assert.equal(await status(send), "ok");
  assert.equal(await status("!run printf hello"), "ok");
  assert.equal(await status("!run forbidden"), "refused", "a denied command stays denied");
  assert.equal(await status(send, channel), "pending_approval");
  const used = (await auditLog.events(tenant)).filter(({ action }) => action === "command_approval.full_autonomy");
  assert.deepEqual(used.map(({ resource }) => resource).sort(), ["example_send", "printf hello"]);
  const cron = await app.createCron({
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: own,
    action: send,
    title: "daily",
    schedule: { everyMs: 60_000 },
    fullAutonomy: true,
  });
  for (const restricted of [true, false]) {
    const result = await app.turn({
      surface: "cron",
      actor: internalActor,
      text: send,
      conversation: { kind: "dm", threadRef: `cron:${cron.id}:fire:${restricted}` },
      origin: { kind: "automation", fire: true, ...(restricted ? { requireCronApprovals: true } : {}) },
    });
    assert.equal(result.status, restricted ? "pending_approval" : "ok");
  }
  await turnSwitch(false);
  assert.equal(await status(send), "pending_approval");
  const at = (threadRef: string, extra = {}) => ({ id: threadRef, threadRef, scopeId: own, ...extra }) as Session;
  const marked = { owner: "U1", fullAutonomy: true as const };
  const crons = {
    list: async (ids: readonly string[] = []) => ids.map((id) => ({ id, ...(id === "mine" ? marked : {}) }) as Cron),
  };
  const root = { ref: "web:U1:t" };
  const sessions = { sameScopeAncestors: async () => [at(root.ref)] };
  const deps = { crons, sessions: { ...sessions, getMany: async () => [] }, runs: { lineage: async () => [] } };
  const turn = {
    personAuthority: true,
    readOnly: false,
    posture: "auto",
    actorId: "U1",
    session: at("web:U1:t"),
    request: { origin, surface: "web" },
  };
  const on = (extra = {}) => fullAutonomyTurn(tenant, { ...turn, ...extra }, deps);
  for (const ref of [root.ref, "dm:D1:1.2"]) assert.ok(await on({ session: at(ref) }), ref);
  assert.ok(await on({ session: at("cron:mine:fire:1") }));
  for (const context of [{ title: "legacy" }, { lastFireNote: { by: "U2" } }, { owner: "U2" }]) {
    const list = async () => [{ id: "mine", ...marked, ...context } as Cron];
    assert.equal(
      await fullAutonomyTurn(tenant, { ...turn, session: at("cron:mine:fire:1") }, { ...deps, crons: { list } }),
      false,
    );
  }
  const outsiders = [`web:U1:meeting:${randomUUID()}`, "slack-account:T1:dm:D1"];
  for (const ref of ["cron:older:fire:1", "webhook:w:1", "loop:l:1", "swarm:s:1", "monitor:m:1", ...outsiders]) {
    assert.equal(await on({ session: at(ref) }), false, ref);
    assert.equal(
      await on({ delegated: { request: turn.request, startedBy: [at(root.ref), at(ref)] } }),
      false,
      `a chat started through ${ref}`,
    );
    root.ref = ref;
    assert.equal(await on({ session: at("agent:main:subagent:1", { parentSessionId: ref }) }), false, `under ${ref}`);
  }
  for (const off of [{ personAuthority: false }, { readOnly: true }, { posture: "strict" }])
    assert.equal(await on(off), false);
});
