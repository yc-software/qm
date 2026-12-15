import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { samePerson } from "../directory/person.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { repliesOffSlack, turnFailureText } from "../surfaces/turn-flow.ts";
import type { WornPersona } from "../types.ts";
import { slackSectionBlocks } from "./mrkdwn.ts";
import {
  type StoredApproval,
  approvalDecisionMessage,
  approvalMessage,
  batchPostMessageArgs,
  clip,
  createApprovalRegistry,
  createThreadTracker,
  recoveredApprovalContext,
  resolveReactionTargets,
  slackPersonaReplyArgs,
  toSlackMrkdwn,
  uploadAttachments,
  uploadFailureNote,
} from "./lib.ts";
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_REQUESTER_ONLY,
  AWAITING_APPROVAL,
  type ApprovalDecision,
  type ApprovalDecisionRecord,
  type PendingApproval,
  approvalDecision,
} from "../surfaces/approval-cards.ts";
import { BATCH_ACTION_IDS, SLACK_MAX_BLOCKS, approvalIdsOnCard } from "./approval-cards.ts";
import { stripAckPrefix } from "../core/orchestrator/turn-helpers.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { TurnResult } from "../types.ts";
import { userFacingFailureClause } from "../core/failure-copy.ts";
import type { CoreTurnBody, TurnFlow } from "../surfaces/turn-flow.ts";
import type { Directory } from "./directory.ts";
import { applyAndLogReactions, cleanAgentReplyForSlack, updateSlackMessage } from "./messaging.ts";

const RESULTS_RETURN = "Results will return to the original conversation.";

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

  interface TurnOutcome {
    result: TurnResult;
    runId?: string;
  }

  async function runTurn(
    body: CoreTurnBody,
    hooks: { onQueued?: (runId: string) => void; deferDeliveryAck?: boolean } = {},
  ): Promise<TurnOutcome> {
    if (deps.externalAccess && body.conversation.kind !== "dm")
      throw new Error("Continue this request privately instead of resuming a shared approval.");
    let runId: string | undefined;
    const result = await flow.callCore(body, {
      ...hooks,
      onQueued: (id) => {
        runId = id;
        hooks.onQueued?.(id);
      },
    });
    return { result, ...(runId ? { runId } : {}) };
  }

  function ackConveyedQuarantine({ result, runId }: TurnOutcome): void {
    if (runId && result.status === "refused" && result.refusalKind === "security_quarantine") {
      flow.ackRunDelivery(runId);
    }
  }

  const pendingSlackApprovals = createApprovalRegistry<SlackApprovalContext>();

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
  ): Promise<void> {
    const args = slackPersonaReplyArgs(ctx.channel, text, ctx.replyThreadTs, {
      threadOnly: ctx.threadOnly,
      unfurlLinks: false,
      persona,
      appPersonaId: deps.personaId,
      chatWebUrl: deps.chatWebUrl,
    });
    for (const batch of batchPostMessageArgs(args)) {
      await client.chat.postMessage(batch);
    }
  }

  function heldCallLister(stored: StoredApproval | undefined): () => Promise<PendingApproval[]> {
    const asker = (stored?.request as { actor?: { externalId?: string } } | undefined)?.actor?.externalId;
    if (!stored?.executesOnApprove || !stored.sessionId || !asker) return async () => [];
    const sessionId = stored.sessionId;
    return async () =>
      (await core.heldCalls(sessionId, asker).catch(swallowAs("slack: list held calls", { approvals: [] }))).approvals;
  }

  async function handleApprovalAction({ ack, body, action, client }: ActionArgs): Promise<void> {
    await ack();
    const parsed = parseBlockAction(action, [...APPROVAL_ACTION_IDS, ...BATCH_ACTION_IDS]);
    if (!parsed) return;
    const { actionId } = parsed;
    const [requestId = "", ...also] = parsed.value.split(" ");

    let ctx = pendingSlackApprovals.get(requestId);
    const click = parseInteractionBody(body);
    const { clickerId, messageTs, messageThreadTs } = click;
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
      let rest: PendingApproval[] = [];
      for (const sibling of approvalIdsOnCard(body).filter((id) => id !== requestId)) {
        const found = await fetchStoredApproval(sibling);
        rest = await heldCallLister(found.state === "found" ? found.stored : undefined)();
        if (rest.length) break;
      }
      if (!rest.length) return deleteInactiveCard();
      const card = approvalMessage(rest);
      await updateSlackMessage(client, channel, messageTs, card.text, card.blocks).catch(
        swallowAs("slack: refresh batch approval card", undefined),
      );
      return;
    }
    const listHeld = heldCallLister(fetched.state === "found" ? fetched.stored : undefined);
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

    let selected: ApprovalDecision = "deny";
    if (actionId === "hilo_allow_all") selected = "once";
    else if (actionId !== "hilo_deny_all") selected = approvalDecision(actionId);
    const approval = {
      requestId,
      approved: selected !== "deny",
      ...(selected !== "deny" ? { scope: selected } : {}),
      ...(also.length ? { also } : {}),
    };
    const deciding = new Set([requestId, ...also]);

    let settled = false;
    const settle = (): void => {
      pendingSlackApprovals.settle(requestId);
      settled = true;
    };

    const delegated = isSubagentThreadRef(ctx.turn.conversation.threadRef);
    const automated = Boolean(automationDestination(ctx.turn));
    const deliversElsewhere = automated || repliesOffSlack(ctx.turn);
    const cardChannel = ctx.approvalChannel;
    const cardIsRemote =
      cardChannel !== ctx.channel || (fetched.state === "found" && !!fetched.stored.executesOnApprove);
    const decided: ApprovalDecisionRecord = { decision: selected, state: "done" };
    const subject = also.length ? { command: `${deciding.size} calls` } : ctx;
    const decisionCard = (extra: string[] = []) => approvalDecisionMessage(subject, decided, extra);
    const updateCard = async (card: { text: string; blocks: Array<Record<string, unknown>> }) => {
      const rest = (await listHeld()).filter((a) => !deciding.has(a.requestId));
      const tail = rest.length ? approvalMessage(rest).blocks : [];
      const blocks = [...card.blocks, ...tail];
      return updateSlackMessage(
        client,
        cardChannel,
        messageTs,
        card.text,
        blocks.length <= SLACK_MAX_BLOCKS ? blocks : tail,
      );
    };
    const retryCard = async (retained?: object) => {
      const held = await listHeld();
      return approvalMessage(
        held.length > 1
          ? held
          : [
              {
                requestId,
                command: ctx.command,
                reason: ctx.reason,
                ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
                ...(ctx.summary ? { summary: ctx.summary } : {}),
                ...(ctx.kind ? { kind: ctx.kind } : {}),
                ...(ctx.grantModes ? { grantModes: ctx.grantModes } : {}),
                ...(ctx.grantCovers ? { grantCovers: ctx.grantCovers } : {}),
                ...retained,
              },
            ],
      );
    };
    await updateCard(approvalDecisionMessage(subject, { ...decided, state: "pending" })).catch(
      swallowAs("slack: update approval message", undefined),
    );
    try {
      const approver = await directory.classifyActor(client, clickerId);
      const onQueued =
        messageTs && !cardIsRemote && !delegated && !deliversElsewhere && !ctx.turn.surfaceTools
          ? (runId: string): void => {
              void core
                .reportRunEditRef(runId, messageTs)
                .catch(swallowAs("slack: delivery-state checkpoint", undefined));
            }
          : undefined;
      const sealedOut = async (result: TurnResult): Promise<boolean> => {
        const retained = result.pendingApprovals?.find((item) => item.requestId === requestId);
        if (result.status !== "pending_approval" || (result.pendingApprovals?.length && !retained)) return false;
        pendingSlackApprovals.remember(requestId, ctx);
        const note = result.reason ?? AWAITING_APPROVAL;
        const retry = await retryCard(retained);
        await updateSlackMessage(
          client,
          cardChannel,
          messageTs,
          `${note} This approval stays pending; try again once the conversation is unblocked.`,
          [{ type: "section", text: { type: "mrkdwn", text: note } }, ...retry.blocks],
        ).catch(swallowAs("slack: update approval message", undefined));
        return true;
      };

      if (selected === "deny") {
        const outcome = await runTurn({ ...ctx.turn, actor: approver, approval }, onQueued ? { onQueued } : {});
        settle();
        if (await sealedOut(outcome.result)) return;
        await updateCard(decisionCard());
        ackConveyedQuarantine(outcome);
        return;
      }

      const outcome = await runTurn(
        { ...ctx.turn, actor: approver, approval },
        { ...(onQueued ? { onQueued } : {}), ...(deliversElsewhere ? { deferDeliveryAck: true } : {}) },
      );
      const result = outcome.result;
      settle();

      if (await sealedOut(result)) return;

      if (result.steered) {
        await updateCard(decisionCard());
        return;
      }

      if (delegated) {
        await updateCard(
          decisionCard([
            result.status === "failed" || result.status === "refused"
              ? `The delegated task could not continue: ${result.reason ?? "execution failed"}`
              : RESULTS_RETURN,
          ]),
        );
        return;
      }

      if (result.status === "ok") {
        if (deliversElsewhere) {
          await updateCard(
            decisionCard([automated ? "Results will be delivered to the destination." : RESULTS_RETURN]),
          );
          return;
        }
        if (ctx.threadOnly && ctx.replyThreadTs) threads.mark(ctx.channel, ctx.replyThreadTs, true);
        const cleanedContinuation = cleanAgentReplyForSlack(result.reply ?? "");
        const replyBody = stripAckPrefix(cleanedContinuation.text, ctx.ackedFirstBlock);
        const { reactions } = cleanedContinuation;
        if (ctx.turn.surfaceTools && !replyBody && !result.attachments?.length && !reactions.length) {
          await updateCard(decisionCard());
          return;
        }
        let reply = result.stopped ? "" : "(no response)";
        if (replyBody) reply = toSlackMrkdwn(replyBody);
        else if (result.attachments?.length || reactions.length) reply = "Done.";
        if (cardIsRemote || !reply || result.persona) {
          await updateCard(decisionCard());
          if (reply) await postApprovalFollowup(client, ctx, reply, result.persona);
        } else {
          const replyBlocks = slackSectionBlocks(reply);
          await updateSlackMessage(
            client,
            cardChannel,
            messageTs,
            reply,
            replyBlocks.length < 48 ? [...replyBlocks, ...approvalDecisionMessage(ctx, decided).blocks] : undefined,
          );
        }
        if (result.attachments?.length) {
          try {
            await uploadAttachments(client, ctx.channel, ctx.replyThreadTs, result.attachments, core);
          } catch (err) {
            console.error("[slack-plugin] file upload failed:", errMessage(err));
            await postApprovalFollowup(client, ctx, uploadFailureNote(err), result.persona);
          }
        }
        const { directives } = resolveReactionTargets(reactions, ctx.allowedTs ?? new Set());
        await applyAndLogReactions(client, ctx.channel, ctx.triggerTs, directives);
        return;
      }

      if (result.status === "silent" || result.status === "queued") {
        await updateCard(decisionCard());
        return;
      }

      if (result.status === "pending_approval") {
        const approvals = result.pendingApprovals ?? [];
        rememberSlackApprovals(approvals, {
          requesterId: ctx.requesterId,
          channel: ctx.channel,
          approvalChannel: cardChannel,
          ...(ctx.replyThreadTs ? { replyThreadTs: ctx.replyThreadTs } : {}),
          ...(ctx.triggerTs ? { triggerTs: ctx.triggerTs } : {}),
          threadOnly: ctx.threadOnly,
          turn: ctx.turn,
          ...(ctx.allowedTs ? { allowedTs: ctx.allowedTs } : {}),
          ...(ctx.slackIdsByPrincipal ? { slackIdsByPrincipal: ctx.slackIdsByPrincipal } : {}),
          ...(ctx.recovered ? { recovered: true } : {}),
        });
        await updateCard(decisionCard(["A new command needs approval; its card will arrive separately."]));
        return;
      }

      const failLink = result.refusalKind === "internal_only" ? null : (result.adminUrl ?? null);
      const failDetail = failLink ? ` Full error: ${failLink}` : "";
      await updateCard(decisionCard([`I can't continue — ${userFacingFailureClause(result)}.${failDetail}`]));
      ackConveyedQuarantine(outcome);
    } catch (err) {
      console.error("%s", `[slack] approval ${requestId} action failed:`, errMessage(err));
      const msg = turnFailureText(err);
      if (settled) {
        await updateSlackMessage(client, cardChannel, messageTs, `⚠️ ${msg}`).catch(
          swallowAs("slack: update approval message", undefined),
        );
        return;
      }
      pendingSlackApprovals.release(requestId);
      const retry = await retryCard();
      await updateSlackMessage(
        client,
        cardChannel,
        messageTs,
        `⚠️ ${clip(msg, 300)} — the approval is still pending; use the buttons to try again.`,
        [
          {
            type: "section",
            text: { type: "mrkdwn", text: `⚠️ ${clip(msg, 300)} — the approval is still pending; try again:` },
          },
          ...retry.blocks,
        ],
      ).catch(swallowAs("slack: update approval message", undefined));
    }
  }

  function registerActions(app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void }): void {
    app.action(/^hilo_/, handleApprovalAction);
  }

  return { rememberSlackApprovals, registerActions };
}
