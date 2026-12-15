import { replyEditNote } from "../delivery/run-result-delivery.ts";
import type { OutgoingAttachment, TurnResult, WornPersona } from "../types.ts";
import { errMessage, reportFailure, swallowAs } from "../util/errors.ts";
import { AWAITING_APPROVAL } from "./approval-cards.ts";
import { unreadFilesNotice } from "./attachments.ts";
import type { ReplyReaction } from "./reactions.ts";
import { postThenAckRunDelivery, refusalDelivery, refusalNote } from "./refusals.ts";
import { outboxDm, RunStalled, turnFailureText, type CoreTurnBody, type TurnFlow } from "./turn-flow.ts";
import { createAckPresenter, createGoalNoticePresenter, type AckPresenter } from "./turn-presenters.ts";

export interface SurfaceTransport {
  post(
    text: string,
    opts?: {
      idempotencyKey?: string;
      runId?: string;
      note?: string;
      notice?: boolean;
      fileIds?: readonly string[];
      persona?: WornPersona;
    },
  ): Promise<string | undefined>;
  postPrivate(text: string, opts?: { transient?: boolean }): Promise<void>;
  edit(ref: string, text: string): Promise<void>;
  remove(ref: string): Promise<void>;
  react(ref: string, name: string, on: boolean): Promise<void>;
  applyReactions(reactions: readonly ReplyReaction[]): Promise<void>;
  typing(on: boolean, run?: { runId: string }): Promise<void>;
  upload(attachments: OutgoingAttachment[]): Promise<{ fileIds?: readonly string[]; failureNote?: string }>;
  render?(markdown: string): string;
  escape?(text: string): string;
  readReply(reply: string): { text: string; reactions: ReplyReaction[] };
}

export type SurfaceTurnBody = Omit<CoreTurnBody, "origin" | "approval">;

export interface SurfaceTurn {
  kind: "dm" | "channel";
  trigger: string;
  where: string;
  unprompted?: boolean;
  synthetic?: boolean;
  fromBot?: boolean;
  prepare(): Promise<SurfaceTurnBody | undefined>;
  ackEmoji: { candidates(): readonly string[]; pick(): Promise<string | undefined> };
  taskAck?: { move(runId: string, first: boolean): Promise<void>; finish(runId: string): Promise<void> };
  handOff?(runId: string, reply: string): Promise<boolean>;
  onAccepted?(): void;
  onRejected?(reason: string): void;
}

export const HANDOFF_INSTRUCTION =
  "When work needs another person's own logins, files or memory, follow the `hand-off` skill.";

export function statusPlaceholderKey(runId: string): string {
  return `status:run:${runId}`;
}

function turnOrigin(turn: SurfaceTurn): NonNullable<CoreTurnBody["origin"]> {
  const at = turn.trigger;
  if (!turn.unprompted) return { kind: "human", ...(at ? { messageTs: at } : {}) };
  if (turn.synthetic) return { kind: "ambient" };
  return { kind: "ambient", ...(at ? { entryTs: at } : {}), ...(turn.fromBot ? {} : { live: true }) };
}

export async function runSurfaceTurn(
  deps: {
    flow: TurnFlow;
    label: string;
    reportEditRef?(runId: string, ref: string): Promise<void>;
    queueProgress?(runId: string, text: string, persona?: WornPersona): Promise<void>;
  },
  transport: SurfaceTransport,
  turn: SurfaceTurn,
): Promise<void> {
  const { label } = deps;
  const { callCore } = deps.flow;
  const unprompted = turn.unprompted === true;
  let queuedRunId: string | undefined;
  let accepted = false;

  const finishTaskAck = () => (queuedRunId ? turn.taskAck?.finish(queuedRunId) : undefined);
  let ack: AckPresenter | undefined;
  const startAck = (): AckPresenter =>
    (ack ??= createAckPresenter({
      taskManaged: !!turn.taskAck,
      postAck: async (text, persona) => {
        if (queuedRunId && durable && deps.queueProgress) return deps.queueProgress(queuedRunId, text, persona);
        const ref = await transport.post(transport.render?.(text) ?? text, {
          ...(queuedRunId ? { idempotencyKey: statusPlaceholderKey(queuedRunId), runId: queuedRunId } : {}),
          ...(persona ? { persona } : {}),
        });
        if (!ref || !queuedRunId || unprompted || !deps.reportEditRef) return;
        try {
          await deps.reportEditRef(queuedRunId, ref);
        } catch (error) {
          await transport
            .remove(ref)
            .catch(swallowAs(`${label}: delete status message after edit-ref failure`, undefined));
          throw error;
        }
      },
      addReaction: (name) => transport.react(turn.trigger, name, true),
      removeReaction: (name) => transport.react(turn.trigger, name, false),
      emojiCandidates: turn.ackEmoji.candidates(),
      emojiPick: turn.taskAck ? undefined : turn.ackEmoji.pick(),
    }));
  const acknowledges = !unprompted || !turn.synthetic;
  if (!unprompted) startAck();
  const goalNotice = unprompted
    ? undefined
    : createGoalNoticePresenter({
        escape: transport.escape ?? String,
        post: (text) => transport.post(text, { notice: true }),
        update: (ref, text) => transport.edit(ref, text),
        onError: (error) => console.error(`[${label}] goal notice update failed:`, errMessage(error)),
      });
  const settleAck = async (): Promise<void> => {
    await ack?.settle().catch(swallowAs(`${label}: ack settle`, undefined));
  };

  const body = await turn.prepare();
  if (!body) return settleAck();
  const durable = outboxDm(body);
  if (!unprompted && body.inboundNotes?.length)
    await transport
      .post(unreadFilesNotice(body.inboundNotes), { notice: true, idempotencyKey: `inbound-files:${turn.trigger}` })
      .catch(swallowAs(`${label}: unread files notice`, undefined));

  const accept = (runId: string, first: boolean) => {
    if (first) queuedRunId = runId;
    accepted = true;
    turn.onAccepted?.();
    return turn.taskAck?.move(runId, first);
  };
  let result: TurnResult;
  try {
    result = await callCore(
      { ...body, origin: turnOrigin(turn), ...(turn.synthetic ? { midTurn: "queue" as const } : {}) },
      {
        deferDeliveryAck: true,
        onReplying: turn.synthetic
          ? undefined
          : () => {
              startAck();
              if (queuedRunId)
                void transport.typing(true, { runId: queuedRunId }).catch(swallowAs(`${label}: typing on`, undefined));
            },
        onQueued: (id) => accept(id, true),
        onSteered: (id) => accept(id, false),
        onFirstBlock: acknowledges
          ? (text, persona) => startAck().onFirstBlock(transport.readReply(text).text, persona)
          : undefined,
        onSurfacePosted: acknowledges ? () => startAck().onSurfacePosted() : undefined,
        onGoal: goalNotice ? (goal) => void goalNotice.onGoal(goal) : undefined,
      },
    );
    await goalNotice?.settle();
  } catch (err) {
    await settleAck();
    if (unprompted) {
      if (!accepted) turn.onRejected?.(errMessage(err));
      console.error(`[${label}] unprompted turn errored (staying quiet) ${turn.where}: ${errMessage(err)}`);
    } else {
      console.error(`[${label}] turn errored ${turn.where}: ${errMessage(err)}`);
      if (queuedRunId && durable && !(err instanceof RunStalled)) return;
      const note = `⚠️ ${turnFailureText(err)}`;
      if (ack?.postedAck()) await transport.post(note);
      else await transport.postPrivate(note);
    }
    return;
  } finally {
    if (queuedRunId) void transport.typing(false).catch(swallowAs(`${label}: typing off`, undefined));
  }

  if (result.steered) {
    await settleAck();
    if (result.stopped) await transport.postPrivate("Stopped.", { transient: true });
    return;
  }

  if (result.status !== "ok") await settleAck();
  if (result.status === "silent" || result.status === "react") {
    if (result.status === "react") {
      const names = result.reactions ?? [];
      if (names.length) await transport.applyReactions([{ names }]);
      console.error(`[${label}] turn.react (acknowledged) ${turn.where} emoji=${names.join(",")}`);
    } else if (unprompted) console.error(`[${label}] turn.silent (no reply) ${turn.where}`);
    return finishTaskAck();
  }
  if (result.status === "pending_approval") {
    if (!result.pendingApprovals?.length) {
      const note = result.reason ?? AWAITING_APPROVAL;
      if (unprompted) console.error(`[${label}] turn.pending_approval (no card) ${turn.where}: ${note}`);
      else if (ack?.postedAck()) await transport.post(note);
      else await transport.postPrivate(note);
    }
    return finishTaskAck();
  }

  if (queuedRunId && durable) {
    if (result.status === "ok") {
      await settleAck();
      await transport.applyReactions(transport.readReply(result.reply ?? "").reactions);
      if (!result.reply && !result.attachments?.length) await finishTaskAck();
    } else if (unprompted) await finishTaskAck();
    return;
  }
  return deliverLive(deps, turn, transport, result, queuedRunId, ack, finishTaskAck);
}

async function deliverLive(
  { flow: { ackRunDelivery, inFlightRuns }, label }: { flow: TurnFlow; label: string },
  turn: SurfaceTurn,
  transport: SurfaceTransport,
  result: TurnResult,
  queuedRunId: string | undefined,
  ack: AckPresenter | undefined,
  finishTaskAck: () => Promise<void> | undefined,
): Promise<void> {
  const afterPost = (post: () => Promise<unknown>) =>
    queuedRunId
      ? postThenAckRunDelivery({
          post,
          ack: () => ackRunDelivery(queuedRunId),
          release: () => inFlightRuns.delete(queuedRunId),
        })
      : post();
  if (result.status === "ok") {
    if (queuedRunId && (await turn.handOff?.(queuedRunId, result.reply ?? ""))) {
      ackRunDelivery(queuedRunId);
      await ack?.settle();
      return finishTaskAck();
    }
    const { text: replyBody, reactions } = transport.readReply(result.reply ?? "");
    const hasNonText = !!(result.attachments?.length || reactions.length || result.pendingApprovals?.length);
    let reply = result.stopped ? "" : "(no response)";
    if (replyBody) reply = transport.render?.(replyBody) ?? replyBody;
    else if (hasNonText) reply = "";
    const deliverReply = async (): Promise<void> => {
      const uploaded = result.attachments?.length ? await transport.upload(result.attachments) : {};
      await ack?.drain();
      const note = replyEditNote(result.retracted);
      const persona = result.persona;
      if (reply || uploaded.fileIds?.length)
        await transport.post(reply, {
          ...(note ? { note } : {}),
          ...(uploaded.fileIds?.length ? { fileIds: uploaded.fileIds } : {}),
          ...(queuedRunId ? { idempotencyKey: `run:${queuedRunId}`, runId: queuedRunId } : {}),
          ...(persona ? { persona } : {}),
        });
      if (uploaded.failureNote) await transport.post(uploaded.failureNote, persona ? { persona } : undefined);
      await transport.applyReactions(reactions);
      await ack?.settle();
      await finishTaskAck();
    };
    try {
      await afterPost(deliverReply);
    } catch (err) {
      await ack?.settle();
      if (!queuedRunId) throw err;
      reportFailure(`${label}: reply post failed; leaving for recovery`, err, `run=${queuedRunId}`);
    }
  } else {
    const delivery = refusalDelivery(result, !!turn.unprompted);
    const note = refusalNote(result, turn.kind);
    const runKey = queuedRunId ? { idempotencyKey: `run:${queuedRunId}` } : undefined;
    if (delivery === "silent") {
      await finishTaskAck();
      if (queuedRunId && result.refusalKind === "security_quarantine") inFlightRuns.delete(queuedRunId);
      else if (queuedRunId) ackRunDelivery(queuedRunId);
      console.error(
        `[${label}] unprompted turn ${result.status} (staying quiet) ${turn.where}: ${result.reason ?? "refused"}`,
      );
      return;
    }
    await afterPost(async () => {
      if (delivery === "thread" || turn.kind === "dm" || ack?.postedAck()) await transport.post(note, runKey);
      else await transport.postPrivate(note);
      await finishTaskAck();
    });
  }
}
