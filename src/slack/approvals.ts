import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { samePerson } from "../directory/person.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { createKeyedQueue } from "../util/async.ts";
import { personalSettingsUrl } from "../util/admin-links.ts";
import { repliesOffSlack, turnFailureText } from "../surfaces/turn-flow.ts";
import type { PendingApproval, TurnResult, WornPersona } from "../types.ts";
import { escapeSlackText, slackSectionBlocks } from "./mrkdwn.ts";
import { SLACK_MESSAGE_MAX_BLOCKS, SLACK_TEXT_LIMIT } from "./delivery.ts";
import { safeClip } from "./safe-cut.ts";
import {
  approvalDecisionMessage,
  approvalMessage,
  batchPostMessageArgs,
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
  approvalOffer,
  approvalReviewNotice,
  approvalReviewView,
  parseApprovalReviewAt,
  storedApprovalCalls,
} from "./approval-cards.ts";
import {
  approvalFields,
  APPROVAL_ACTION_IDS,
  APPROVAL_REQUESTER_ONLY,
  APPROVAL_REVIEW_ACTION_IDS,
  AWAITING_APPROVAL,
  type ApprovalDecisionRecord,
  approvalDecision,
  approvalsShown,
  parseApprovalCardValue,
} from "../surfaces/approval-cards.ts";
import { stripAckPrefix } from "../core/orchestrator/turn-helpers.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import type { SlackCoreClient, StoredApprovalView } from "../api/slack-core-client.ts";
import { userFacingFailureClause } from "../core/failure-copy.ts";
import type { CoreTurnBody, TurnFlow } from "../surfaces/turn-flow.ts";
import type { Directory } from "./directory.ts";
import { applyAndLogReactions, cleanAgentReplyForSlack, updateSlackMessage } from "./messaging.ts";

const RESULTS_RETURN = "Results will return to the original conversation.";
const RESULTS_DELIVERED = "Results will be delivered to the destination.";
const STALE_CARD = "This card was out of date. Review the request and choose again.";
function withApprovalNotice(text: string, notice: string): string {
  return notice && notice.length + 1 + text.length <= SLACK_TEXT_LIMIT ? `${notice}\n${text}` : text;
}

const CARD_NOT_READY = {
  busy: "This approval is being resolved right now — give it a moment.",
  unavailable: "I couldn't check on that approval just now — try the button again in a moment.",
  gone: "This approval is no longer active.",
  foreign: APPROVAL_REQUESTER_ONLY,
};
const REVIEW_TURN = { hilo_review: 0, hilo_review_prev: -1, hilo_review_next: 1 };

interface ActionArgs {
  ack: () => Promise<void>;
  body: unknown;
  action: unknown;
  client: any;
}

interface SlackCardContext {
  requesterId: string | undefined;
  channel: string;
  replyThreadTs?: string;
  triggerTs?: string;
  threadOnly: boolean;
  approvalChannel: string;
  turn: Omit<CoreTurnBody, "approval">;
  allowedTs?: Set<string>;
  slackIdsByPrincipal?: ReadonlyMap<string, string>;
  ackedFirstBlock?: string;
  recovered?: boolean;
}

type SlackApprovalContext = Omit<PendingApproval, "requestId"> & SlackCardContext;

export interface Approvals {
  rememberSlackApprovals(approvals: NonNullable<TurnResult["pendingApprovals"]>, ctx: SlackCardContext): void;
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
  const byApproval = createKeyedQueue<string>();

  function rememberSlackApprovals(approvals: NonNullable<TurnResult["pendingApprovals"]>, ctx: SlackCardContext): void {
    for (const { requestId, ...approval } of approvals)
      pendingSlackApprovals.remember(requestId, { ...ctx, ...approval });
  }

  type StoredApprovalFetch =
    { state: "found"; stored: StoredApprovalView } | { state: "gone" } | { state: "unavailable" };

  async function fetchStoredApproval(requestId: string): Promise<StoredApprovalFetch> {
    try {
      const stored = await core.getApproval(requestId);
      if (!stored) return { state: "gone" };
      return { state: "found", stored };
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

  interface ReadyCard {
    state: "ready";
    ctx: SlackApprovalContext;
    calls: PendingApproval[];
  }
  type Resolved = { state: "busy" | "unavailable" | "gone" | "foreign" } | ReadyCard;

  async function resolveCard(
    client: any,
    cardId: string,
    clickerId: string,
    at: { channel: string; threadTs?: string },
    declineShown?: string,
  ): Promise<Resolved> {
    if (pendingSlackApprovals.busy(cardId)) return { state: "busy" };
    let ctx = pendingSlackApprovals.get(cardId);
    const fetched = at.channel ? await fetchStoredApproval(cardId) : ({ state: "unavailable" } as const);
    if (fetched.state === "unavailable" && (!ctx || declineShown !== approvalsShown([{ requestId: cardId, ...ctx }])))
      return { state: "unavailable" };
    if (fetched.state === "gone") {
      pendingSlackApprovals.settle(cardId);
      return { state: "gone" };
    }
    const rebuilt = fetched.state === "found" ? recoveredApprovalContext(fetched.stored, at) : null;
    if (rebuilt && !ctx) {
      pendingSlackApprovals.remember(cardId, { ...rebuilt, recovered: true } as SlackApprovalContext);
      ctx = pendingSlackApprovals.get(cardId);
      console.log(`[slack-plugin] recovered approval ${cardId} from core (in-memory context was lost)`);
    } else if (rebuilt && ctx) {
      const { channel: _c, replyThreadTs: _r, threadOnly: _t, approvalChannel: _a, turn, ...fresh } = rebuilt;
      ctx = { ...ctx, ...fresh, turn: turn as SlackApprovalContext["turn"], recovered: true };
    }
    if (!ctx) return { state: "gone" };

    const requesterMatches =
      clickerId === ctx.requesterId ||
      (ctx.recovered === true &&
        samePerson((await directory.classifyActor(client, clickerId)).externalId, ctx.requesterId));
    if (!requesterMatches) return { state: "foreign" };
    const calls = storedApprovalCalls({ ...(fetched.state === "found" ? fetched.stored : ctx), requestId: cardId });
    return { state: "ready", ctx, calls };
  }

  interface PostedCard {
    clickerId: string;
    client: any;
    cardId: string;
    channel: string;
    messageTs: string | undefined;
    messageBlocks: Array<Record<string, unknown>>;
  }

  async function redrawCard(posted: PostedCard, calls: readonly PendingApproval[], notice = STALE_CARD): Promise<void> {
    const { client, cardId, channel, messageTs, messageBlocks } = posted;
    const card = approvalMessage(calls, cardId);
    const blocks = withOrigin(notice ? [...slackSectionBlocks(notice), ...card.blocks] : card.blocks, messageBlocks);
    const fallback = withApprovalNotice(card.text, notice);
    if (notice && fallback === card.text) await tellClicker(client, channel, posted.clickerId, notice);
    await updateSlackMessage(client, channel, messageTs, fallback, blocks).catch(
      swallowAs("slack: redraw approval card", undefined),
    );
  }

  async function deleteInactiveCard({ client, channel, messageTs }: PostedCard): Promise<void> {
    if (channel && messageTs)
      await client.chat
        .delete({ channel, ts: messageTs })
        .catch(swallowAs("slack: delete inactive approval card", undefined));
  }

  async function tellClicker(client: any, channel: string, user: string, text: string): Promise<void> {
    if (channel && user)
      await client.chat.postEphemeral({ channel, user, text }).catch(swallowAs("slack: chat.postEphemeral", undefined));
  }

  async function showReview(
    client: any,
    click: ReturnType<typeof parseInteractionBody>,
    pressed: { actionId: (typeof APPROVAL_REVIEW_ACTION_IDS)[number]; value: string },
  ): Promise<void> {
    const card = pressed.actionId === "hilo_review" ? parseApprovalCardValue(pressed.value) : undefined;
    const threadTs = click.messageThreadTs ? { threadTs: click.messageThreadTs } : {};
    const before = card
      ? { card: card.cardId, channel: click.channel ?? "", ...threadTs, page: 0 }
      : parseApprovalReviewAt(click.view?.privateMetadata);
    if (!before) return;
    const at = { ...before, page: before.page + REVIEW_TURN[pressed.actionId] };
    let viewId = click.view?.id;
    if (card) {
      const opened = await client.views
        .open({ trigger_id: click.triggerId, view: approvalReviewNotice(at, "Loading…") })
        .catch(swallowAs("slack: open approval review", null));
      viewId = opened?.view?.id;
    }
    if (!viewId) return tellClicker(client, at.channel, click.clickerId, "I couldn't open that just now — try again.");
    const posted = {
      client,
      clickerId: click.clickerId,
      cardId: at.card,
      channel: at.channel,
      messageTs: click.messageTs,
      messageBlocks: click.messageBlocks,
    };
    const resolved = await byApproval(at.card, async () => {
      const now = await resolveCard(client, at.card, click.clickerId, at);
      if (!card) return now;
      if (now.state === "gone") await deleteInactiveCard(posted);
      const stale = now.state === "ready" && card.shown !== approvalsShown(now.calls);
      if (stale) await redrawCard(posted, now.calls);
      return now;
    });
    const view =
      resolved.state === "ready"
        ? approvalReviewView(resolved.calls, at)
        : approvalReviewNotice(at, CARD_NOT_READY[resolved.state]);
    await client.views.update({ view_id: viewId, view }).catch(swallowAs("slack: show approval review", undefined));
  }

  async function handleApprovalAction({ ack, body, action, client }: ActionArgs): Promise<void> {
    await ack();
    const decide = parseBlockAction(action, APPROVAL_ACTION_IDS);
    const review = decide ? undefined : parseBlockAction(action, APPROVAL_REVIEW_ACTION_IDS);
    const click = parseInteractionBody(body);
    if (review?.value) return showReview(client, click, review);
    if (!decide?.value) return;

    const { cardId, shown } = parseApprovalCardValue(decide.value);
    const { clickerId, messageTs, messageThreadTs, messageBlocks } = click;
    const channel = click.channel ?? pendingSlackApprovals.get(cardId)?.channel ?? "";
    const posted = { client, cardId, channel, messageTs, messageBlocks, clickerId };
    const pressed = approvalDecision(decide.actionId);
    const clicked = pressed === "session" ? null : pressed;
    const turn = await byApproval(
      cardId,
      async (): Promise<{ say: string } | (ReadyCard & { displayed: PendingApproval[] }) | null> => {
        const at = { channel, ...(messageThreadTs ? { threadTs: messageThreadTs } : {}) };
        const resolved = await resolveCard(client, cardId, clickerId, at, clicked === "deny" ? shown : undefined);
        if (resolved.state === "gone") await deleteInactiveCard(posted);
        if (resolved.state === "gone") return null;
        if (resolved.state !== "ready") return { say: CARD_NOT_READY[resolved.state] };
        const displayed = resolved.calls;
        if (clicked !== "deny") {
          if (!clicked || shown !== approvalsShown(displayed)) {
            await redrawCard(posted, displayed);
            return null;
          }
          const { refusal, always } = approvalOffer(displayed);
          if (refusal || (clicked === "always" && !always)) {
            const notice = refusal ? "" : "Always allow is unavailable for this request.";
            await redrawCard(posted, displayed, notice);
            return null;
          }
        }
        return pendingSlackApprovals.begin(cardId).state === "ready" ? { ...resolved, displayed } : null;
      },
    );
    if (!turn || !clicked) return;
    if ("say" in turn) return tellClicker(client, channel, clickerId, turn.say);

    const { ctx, displayed } = turn;
    const requestIds = displayed.map((call) => call.requestId);
    const [first = cardId, ...also] = requestIds;
    const approval = {
      requestId: first,
      approved: clicked !== "deny",
      ...(clicked !== "deny" ? { scope: clicked } : {}),
      ...(also.length ? { also } : {}),
    };

    let accepted = false;
    let reopened = false;

    const delegated = isSubagentThreadRef(ctx.turn.conversation.threadRef);
    const automated = Boolean(automationDestination(ctx.turn));
    const deliversElsewhere = automated || repliesOffSlack(ctx.turn);
    const decided: ApprovalDecisionRecord = { decision: clicked, state: "done" };
    const decisionCard = (extra: string[] = []) => approvalDecisionMessage(displayed, decided, extra, settingsUrl);
    const elsewhere = automated && !delegated ? RESULTS_DELIVERED : RESULTS_RETURN;
    const receipt = decisionCard(clicked !== "deny" && (delegated || deliversElsewhere) ? [elsewhere] : []);
    let drawn = "";
    const draw = async (card: { text: string; blocks?: Array<Record<string, unknown>> }): Promise<void> => {
      if (card.text === drawn) return;
      const blocks = card.blocks && withOrigin(card.blocks, messageBlocks);
      await updateSlackMessage(client, ctx.approvalChannel, messageTs, card.text, blocks);
      drawn = card.text;
    };
    const held = async (retained: PendingApproval[] = []): Promise<PendingApproval[] | null> => {
      const now = await fetchStoredApproval(cardId);
      if (now.state === "gone") return null;
      if (now.state === "unavailable") {
        const byId = new Map(retained.map((call) => [call.requestId, call]));
        return displayed.map((call) => byId.get(call.requestId) ?? call);
      }
      return storedApprovalCalls({ ...now.stored, requestId: cardId });
    };
    const reopen = async (text: string, lead: string, calls: PendingApproval[]): Promise<boolean> => {
      const card = approvalMessage(calls, cardId);
      const notice = slackSectionBlocks(escapeSlackText(lead));
      const room = SLACK_MESSAGE_MAX_BLOCKS - withOrigin(card.blocks, messageBlocks).length;
      const fallback = withApprovalNotice(card.text, escapeSlackText(text));
      if (text && fallback === card.text) await tellClicker(client, channel, clickerId, escapeSlackText(text));
      const shownAgain = await draw({
        text: fallback,
        blocks: [...notice.splice(0, room), ...card.blocks],
      })
        .then(() => true)
        .catch(swallowAs("slack: update approval message", false));
      const leader = calls.find((call) => call.requestId === cardId);
      pendingSlackApprovals.remember(cardId, { ...ctx, ...(leader ? approvalFields(leader) : {}) });
      reopened = true;
      if (notice.length) {
        for (const batch of batchPostMessageArgs({ channel, blocks: notice })) {
          await client.chat
            .postEphemeral({ ...batch, user: clickerId })
            .catch(swallowAs("slack: continue approval notice", undefined));
        }
      }
      return shownAgain;
    };
    await draw(approvalDecisionMessage(displayed, { ...decided, state: "pending" })).catch(
      swallowAs("slack: update approval message", undefined),
    );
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
      accepted = true;

      if (result.status === "pending_approval") {
        const retained = result.pendingApprovals ?? [];
        const left =
          !also.length && retained.length === 1 && retained[0]?.requestId === first ? retained : await held(retained);
        if (left) {
          const note = result.reason ?? AWAITING_APPROVAL;
          await reopen(note, note, left);
          return;
        }
      }

      const why = userFacingFailureClause(result);
      if (result.refusalKind === "approval_expired") {
        const reason = `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
        conveyed = await draw(approvalDecisionMessage(displayed, { ...decided, state: "inactive" }, [reason]))
          .then(() => true)
          .catch(swallowAs("slack: update approval message", false));
        return;
      }
      const stopped = result.status === "refused" || result.status === "failed";
      const left = stopped ? await held() : null;
      if (left) {
        const note = `⚠️ ${why} — the approval is still pending.`;
        conveyed = await reopen(note, note, left);
        return;
      }

      if (clicked === "deny" || result.steered) {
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
        await draw(decisionCard(["Another request needs approval; its card will arrive separately."]));
        return;
      }

      const failLink = result.refusalKind === "internal_only" ? null : (result.adminUrl ?? null);
      const failDetail = failLink ? ` Full error: ${failLink}` : "";
      await draw(decisionCard([`I can't continue — ${why}.${failDetail}`]));
      conveyed = true;
    } catch (err) {
      console.error("%s", `[slack] approval ${cardId} action failed:`, errMessage(err));
      const msg = turnFailureText(err);
      const left = accepted ? null : await held();
      if (!left) {
        await draw(decisionCard([`⚠️ ${msg}`])).catch(swallowAs("slack: update approval message", undefined));
        return;
      }
      await reopen(
        `⚠️ ${safeClip(msg, 300)} — the approval is still pending; use the buttons to try again.`,
        `⚠️ ${safeClip(msg, 300)} — the approval is still pending; try again:`,
        left,
      );
    } finally {
      if (!reopened) pendingSlackApprovals.settle(cardId);
      const quarantined = outcome?.result.refusalKind === "security_quarantine";
      if (outcome) settleRunDelivery(outcome, conveyed && (clicked === "deny" || !deliversElsewhere || quarantined));
    }
  }

  function registerActions(app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void }): void {
    app.action(/^hilo_/, handleApprovalAction);
  }

  return { rememberSlackApprovals, registerActions };
}
