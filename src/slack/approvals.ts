import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { samePerson } from "../directory/person.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { personalSettingsUrl } from "../util/admin-links.ts";
import { repliesOffSlack, turnFailureText } from "../surfaces/turn-flow.ts";
import type { WornPersona } from "../types.ts";
import { slackSectionBlocks } from "./mrkdwn.ts";
import {
  type StoredApproval,
  approvalDecisionMessage,
  approvalMessage,
  batchPostMessageArgs,
  clip,
  postWithVerify,
  createApprovalRegistry,
  createThreadTracker,
  recoveredApprovalContext,
  resolveReactionTargets,
  slackPersonaReplyArgs,
  toSlackMrkdwn,
  uploadAttachments,
  uploadFailureNote,
  withOrigin,
} from "./lib.ts";
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_REQUESTER_ONLY,
  APPROVAL_SCOPE_ACTION_ID,
  AWAITING_APPROVAL,
  type ApprovalDecisionRecord,
  approvalDecision,
  narrowerScope,
  parseScopeChoice,
} from "../surfaces/approval-cards.ts";
import { stripAckPrefix } from "../core/orchestrator/turn-helpers.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { TurnResult } from "../types.ts";
import { userFacingFailureClause } from "../core/failure-copy.ts";
import type { CoreTurnBody, TurnFlow } from "../surfaces/turn-flow.ts";
import type { Directory } from "./directory.ts";
import { applyAndLogReactions, cleanAgentReplyForSlack, updateSlackMessage } from "./messaging.ts";

const RESULTS_RETURN = "Results will return to the original conversation.";
const RESULTS_DELIVERED = "Results will be delivered to the destination.";

interface ActionArgs {
  ack: () => Promise<void>;
  body: unknown;
  action: unknown;
  client: any;
}

interface SlackApprovalContext {
  requesterId: string | undefined;
  channel: string;
  replyThreadTs?: string;
  triggerTs?: string;
  threadOnly: boolean;
  approvalChannel: string;
  command: string;
  reason: string;
  purpose?: string;
  summary?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
  grantCovers?: string;
  grantCaution?: string;
  call?: { tool: string; input: Record<string, unknown> };
  turn: Omit<CoreTurnBody, "approval">;
  allowedTs?: Set<string>;
  slackIdsByPrincipal?: ReadonlyMap<string, string>;
  ackedFirstBlock?: string;
  recovered?: boolean;
}

export interface Approvals {
  rememberSlackApprovals(
    approvals: NonNullable<TurnResult["pendingApprovals"]>,
    ctx: Omit<SlackApprovalContext, "command" | "reason">,
  ): void;
  registerActions(app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void }): void;
}

export function createApprovals(deps: {
  personaId?: string;
  externalAccess?: boolean;
  core: SlackCoreClient;
  flow: TurnFlow;
  directory: Directory;
  threads: ReturnType<typeof createThreadTracker>;
  chatWebUrl?: string;
}): Approvals {
  const { core, flow, directory, threads } = deps;
  const settingsUrl = deps.chatWebUrl ? `${personalSettingsUrl(deps.chatWebUrl)}#approvals` : undefined;

  interface TurnOutcome {
    result: TurnResult;
    runId?: string;
  }

  async function runTurn(
    body: CoreTurnBody,
    hooks: { onQueued?: (runId: string) => void | Promise<void>; deferDeliveryAck?: boolean } = {},
  ): Promise<TurnOutcome> {
    if (deps.externalAccess && body.conversation.kind !== "dm")
      throw new Error("Continue this request privately instead of resuming a shared approval.");
    let runId: string | undefined;
    const result = await flow.callCore(body, {
      ...hooks,
      onQueued: (id) => {
        runId = id;
        return hooks.onQueued?.(id);
      },
    });
    return { result, ...(runId ? { runId } : {}) };
  }

  function settleRunDelivery({ result, runId }: TurnOutcome, shown: boolean): void {
    if (!runId || (result.status !== "ok" && result.status !== "refused" && result.status !== "failed")) return;
    if (shown) flow.ackRunDelivery(runId);
    else flow.inFlightRuns.delete(runId);
  }

  const pendingSlackApprovals = createApprovalRegistry<SlackApprovalContext>();
  const cardWrites = new Map<string, Promise<unknown>>();

  function writeCardInOrder<T>(requestId: string, write: () => Promise<T>): Promise<T> {
    const turn = (cardWrites.get(requestId) ?? Promise.resolve()).then(write);
    const tail = turn.catch(() => {});
    cardWrites.set(requestId, tail);
    void tail.then(() => {
      if (cardWrites.get(requestId) === tail) cardWrites.delete(requestId);
    });
    return turn;
  }

  function rememberSlackApprovals(
    approvals: NonNullable<TurnResult["pendingApprovals"]>,
    ctx: Omit<SlackApprovalContext, "command" | "reason">,
  ): void {
    for (const approval of approvals) {
      pendingSlackApprovals.remember(approval.requestId, {
        ...ctx,
        command: approval.command,
        reason: approval.reason,
        ...(approval.purpose ? { purpose: approval.purpose } : {}),
        ...(approval.summary ? { summary: approval.summary } : {}),
        ...(approval.kind ? { kind: approval.kind } : {}),
        ...(approval.grantModes ? { grantModes: approval.grantModes } : {}),
        ...(approval.grantCovers ? { grantCovers: approval.grantCovers } : {}),
        ...(approval.grantCaution ? { grantCaution: approval.grantCaution } : {}),
        ...(approval.call ? { call: approval.call } : {}),
      });
    }
  }

  type StoredApprovalFetch = { state: "found"; stored: StoredApproval } | { state: "gone" } | { state: "unavailable" };

  async function fetchStoredApproval(requestId: string): Promise<StoredApprovalFetch> {
    try {
      const stored = await core.getApproval(requestId);
      if (!stored) return { state: "gone" };
      return { state: "found", stored: stored as StoredApproval };
    } catch (err) {
      console.error("[slack-plugin] approval recovery fetch failed:", errMessage(err));
      return { state: "unavailable" };
    }
  }

  async function postApprovalFollowup(
    client: any,
    ctx: SlackApprovalContext,
    text: string,
    persona?: WornPersona,
    runId?: string,
  ): Promise<void> {
    const args = slackPersonaReplyArgs(ctx.channel, text, ctx.replyThreadTs, {
      threadOnly: ctx.threadOnly,
      unfurlLinks: false,
      persona,
      appPersonaId: deps.personaId,
      chatWebUrl: deps.chatWebUrl,
    });
    if (runId) {
      await postWithVerify(client, args, `run:${runId}`);
      return;
    }
    for (const batch of batchPostMessageArgs(args)) {
      await client.chat.postMessage(batch);
    }
  }

  async function handleApprovalAction({ ack, body, action, client }: ActionArgs): Promise<void> {
    await ack();
    const decide = parseBlockAction(action, APPROVAL_ACTION_IDS);
    const pick = decide ? undefined : parseScopeChoice(parseBlockAction(action, [APPROVAL_SCOPE_ACTION_ID])?.value);
    const requestId = decide?.value ?? pick?.requestId;
    if (!requestId) return;

    let ctx = pendingSlackApprovals.get(requestId);
    const click = parseInteractionBody(body);
    const { clickerId, messageTs, messageThreadTs, messageBlocks } = click;
    const channel = click.channel ?? ctx?.channel ?? "";

    if (pendingSlackApprovals.busy(requestId)) {
      if (channel && clickerId) {
        await client.chat
          .postEphemeral({
            channel,
            user: clickerId,
            text: "This approval is being resolved right now — give it a moment.",
          })
          .catch(swallowAs("slack: chat.postEphemeral", undefined));
      }
      return;
    }

    const fetched = channel ? await fetchStoredApproval(requestId) : ({ state: "unavailable" } as const);
    if (fetched.state === "unavailable" && !ctx) {
      if (channel && clickerId) {
        await client.chat
          .postEphemeral({
            channel,
            user: clickerId,
            text: "I couldn't check on that approval just now — try the button again in a moment.",
          })
          .catch(swallowAs("slack: chat.postEphemeral", undefined));
      }
      return;
    }
    const deleteInactiveCard = async (): Promise<void> => {
      if (channel && messageTs)
        await client.chat
          .delete({ channel, ts: messageTs })
          .catch(swallowAs("slack: delete inactive approval card", undefined));
    };
    if (fetched.state === "gone") {
      pendingSlackApprovals.settle(requestId);
      return deleteInactiveCard();
    }
    const rebuilt =
      fetched.state === "found"
        ? recoveredApprovalContext(fetched.stored, {
            channel,
            ...(messageThreadTs ? { threadTs: messageThreadTs } : {}),
          })
        : null;
    if (rebuilt && !ctx) {
      pendingSlackApprovals.remember(requestId, { ...rebuilt, recovered: true } as SlackApprovalContext);
      ctx = pendingSlackApprovals.get(requestId);
      console.log(`[slack-plugin] recovered approval ${requestId} from core (in-memory context was lost)`);
    } else if (rebuilt && ctx) {
      ctx = {
        ...ctx,
        requesterId: rebuilt.requesterId,
        turn: rebuilt.turn as SlackApprovalContext["turn"],
        ...(rebuilt.kind ? { kind: rebuilt.kind } : {}),
        ...(rebuilt.grantModes ? { grantModes: rebuilt.grantModes } : {}),
        ...(rebuilt.grantCovers ? { grantCovers: rebuilt.grantCovers } : {}),
        ...(rebuilt.grantCaution ? { grantCaution: rebuilt.grantCaution } : {}),
        ...(rebuilt.call ? { call: rebuilt.call } : {}),
        recovered: true,
      };
    }

    if (!ctx) return deleteInactiveCard();

    const requesterMatches =
      clickerId === ctx.requesterId ||
      (ctx.recovered === true &&
        samePerson((await directory.classifyActor(client, clickerId)).externalId, ctx.requesterId));
    if (!requesterMatches) {
      await client.chat
        .postEphemeral({
          channel,
          user: clickerId,
          text: APPROVAL_REQUESTER_ONLY,
        })
        .catch(swallowAs("slack: chat.postEphemeral", undefined));
      return;
    }

    if (pick) {
      const card = approvalMessage([{ requestId, ...ctx }], { scope: pick.scope, settingsUrl });
      await writeCardInOrder(requestId, async () => {
        if (pendingSlackApprovals.busy(requestId) || !pendingSlackApprovals.get(requestId)) return;
        await updateSlackMessage(client, channel, messageTs, card.text, withOrigin(card.blocks, messageBlocks));
      }).catch(swallowAs("slack: redraw approval scope", undefined));
      return;
    }
    if (!decide) return;

    const begun = pendingSlackApprovals.begin(requestId);
    if (begun.state === "busy") {
      await client.chat
        .postEphemeral({
          channel,
          user: clickerId,
          text: "Still working on your previous click — give it a moment.",
        })
        .catch(swallowAs("slack: chat.postEphemeral", undefined));
      return;
    }
    if (begun.state !== "ready") return;

    const clicked = approvalDecision(decide.actionId);
    const picked = click.selectedOptions.map(parseScopeChoice).find((choice) => choice?.requestId === requestId);
    const selected = clicked === "deny" || !picked ? clicked : narrowerScope(clicked, picked.scope);
    const approval = {
      requestId,
      approved: selected !== "deny",
      ...(selected !== "deny" ? { scope: selected } : {}),
    };

    let settled = false;
    const settle = (): void => {
      pendingSlackApprovals.settle(requestId);
      settled = true;
    };

    const delegated = isSubagentThreadRef(ctx.turn.conversation.threadRef);
    const automated = Boolean(automationDestination(ctx.turn));
    const deliversElsewhere = automated || repliesOffSlack(ctx.turn);
    const decided: ApprovalDecisionRecord = { decision: selected, state: "done" };
    const decisionCard = (extra: string[] = []) => approvalDecisionMessage(ctx, decided, extra, settingsUrl);
    const elsewhere = automated && !delegated ? RESULTS_DELIVERED : RESULTS_RETURN;
    const receipt = decisionCard(selected !== "deny" && (delegated || deliversElsewhere) ? [elsewhere] : []);
    let drawn = "";
    const draw = async (card: { text: string; blocks?: Array<Record<string, unknown>> }): Promise<void> => {
      if (card.text === drawn) return;
      const blocks = card.blocks && withOrigin(card.blocks, messageBlocks);
      await writeCardInOrder(requestId, () =>
        updateSlackMessage(client, ctx.approvalChannel, messageTs, card.text, blocks),
      );
      drawn = card.text;
    };
    const reopen = (text: string, lead: string, view?: Partial<StoredApproval>) =>
      draw({
        text,
        blocks: [...slackSectionBlocks(lead), ...approvalMessage([{ requestId, ...ctx, ...view }]).blocks],
      })
        .then(() => true)
        .catch(swallowAs("slack: update approval message", false));
    await draw(approvalDecisionMessage(ctx, { ...decided, state: "pending" })).catch(
      swallowAs("slack: update approval message", undefined),
    );
    const taken = async (): Promise<boolean> => (await fetchStoredApproval(requestId)).state === "gone";
    let outcome: TurnOutcome | undefined;
    let conveyed = false;
    try {
      const approver = await directory.classifyActor(client, clickerId);
      outcome = await runTurn(
        { ...ctx.turn, actor: approver, approval },
        {
          onQueued: () => draw(receipt).catch(swallowAs("slack: update approval message", undefined)),
          deferDeliveryAck: true,
        },
      );
      const result = outcome.result;
      settle();

      const retained = result.pendingApprovals?.find((item) => item.requestId === requestId);
      if (result.status === "pending_approval" && (retained || !(await taken()))) {
        pendingSlackApprovals.remember(requestId, {
          ...ctx,
          ...(retained?.grantModes ? { grantModes: retained.grantModes } : {}),
        });
        const note = result.reason ?? AWAITING_APPROVAL;
        await reopen(
          `${note} This approval stays pending; try again once the conversation is unblocked.`,
          note,
          retained,
        );
        return;
      }

      const why = userFacingFailureClause(result);
      if (result.refusalKind === "approval_expired") {
        const reason = `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
        conveyed = await draw(approvalDecisionMessage(ctx, { ...decided, state: "inactive" }, [reason]))
          .then(() => true)
          .catch(swallowAs("slack: update approval message", false));
        return;
      }
      const stopped = result.status === "refused" || result.status === "failed";
      if (stopped && !(await taken())) {
        pendingSlackApprovals.remember(requestId, ctx);
        const note = `⚠️ ${why} — the approval is still pending.`;
        conveyed = await reopen(note, note);
        return;
      }

      if (selected === "deny" || result.steered) {
        await draw(receipt);
        conveyed = true;
        return;
      }

      if (delegated) {
        const failed = `The delegated task could not continue: ${result.reason ?? "execution failed"}`;
        await draw(stopped ? decisionCard([failed]) : receipt);
        conveyed = true;
        return;
      }

      if (result.status === "ok") {
        if (deliversElsewhere) {
          await draw(receipt);
          return;
        }
        if (ctx.threadOnly && ctx.replyThreadTs) threads.mark(ctx.channel, ctx.replyThreadTs, true);
        const cleanedContinuation = cleanAgentReplyForSlack(result.reply ?? "");
        const replyBody = stripAckPrefix(cleanedContinuation.text, ctx.ackedFirstBlock);
        await draw(receipt);
        if (replyBody) await postApprovalFollowup(client, ctx, toSlackMrkdwn(replyBody), result.persona, outcome.runId);
        if (result.attachments?.length) {
          try {
            await uploadAttachments(client, ctx.channel, ctx.replyThreadTs, result.attachments, core);
          } catch (err) {
            console.error("[slack-plugin] file upload failed:", errMessage(err));
            await postApprovalFollowup(client, ctx, uploadFailureNote(err), result.persona);
          }
        }
        conveyed = true;
        const { directives } = resolveReactionTargets(cleanedContinuation.reactions, ctx.allowedTs ?? new Set());
        await applyAndLogReactions(client, ctx.channel, ctx.triggerTs, directives);
        return;
      }

      if (result.status === "silent" || result.status === "queued" || result.status === "react") {
        await draw(receipt);
        return;
      }

      if (result.status === "pending_approval") {
        const approvals = result.pendingApprovals ?? [];
        rememberSlackApprovals(approvals, {
          requesterId: ctx.requesterId,
          channel: ctx.channel,
          approvalChannel: ctx.approvalChannel,
          ...(ctx.replyThreadTs ? { replyThreadTs: ctx.replyThreadTs } : {}),
          ...(ctx.triggerTs ? { triggerTs: ctx.triggerTs } : {}),
          threadOnly: ctx.threadOnly,
          turn: ctx.turn,
          ...(ctx.allowedTs ? { allowedTs: ctx.allowedTs } : {}),
          ...(ctx.slackIdsByPrincipal ? { slackIdsByPrincipal: ctx.slackIdsByPrincipal } : {}),
          ...(ctx.recovered ? { recovered: true } : {}),
        });
        await draw(decisionCard(["A new command needs approval; its card will arrive separately."]));
        return;
      }

      const failLink = result.refusalKind === "internal_only" ? null : (result.adminUrl ?? null);
      const failDetail = failLink ? ` Full error: ${failLink}` : "";
      await draw(decisionCard([`I can't continue — ${why}.${failDetail}`]));
      conveyed = true;
    } catch (err) {
      console.error("%s", `[slack] approval ${requestId} action failed:`, errMessage(err));
      const msg = turnFailureText(err);
      if (settled || (await taken())) {
        if (!settled) settle();
        await draw(decisionCard([`⚠️ ${msg}`])).catch(swallowAs("slack: update approval message", undefined));
        return;
      }
      pendingSlackApprovals.release(requestId);
      await reopen(
        `⚠️ ${clip(msg, 300)} — the approval is still pending; use the buttons to try again.`,
        `⚠️ ${clip(msg, 300)} — the approval is still pending; try again:`,
      );
    } finally {
      const quarantined = outcome?.result.refusalKind === "security_quarantine";
      if (outcome) settleRunDelivery(outcome, conveyed && (selected === "deny" || !deliversElsewhere || quarantined));
    }
  }

  function registerActions(app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void }): void {
    app.action(/^hilo_/, handleApprovalAction);
  }

  return { rememberSlackApprovals, registerActions };
}
