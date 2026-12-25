import { backwardMessages } from "../sessions/session-share.ts";
import { isDeepStrictEqual } from "node:util";
import type { Run } from "../runs/run-store.ts";
import { isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { Tenant } from "../tenants/context.ts";
import { samePerson } from "../directory/person.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import {
  CHAT_PAGE,
  expired,
  interveningDelivery,
  interruptedReply,
  readHistory,
  type HistoryWindow,
  spoke,
  hasChatAttachments,
  type History,
} from "./merge-chat.ts";

type InterruptionCheck = (seq: number, replySeq: number, at: number) => Promise<string | boolean>;

interface Reply {
  id: string;
  text: string;
  confirmed: boolean;
  steer?: { reply: Item; at: number };
}

export function currentInstruction(
  start: History,
  run: Run,
  replied: Run,
  { evidence: entries, nonPersonal }: { evidence: Reply[]; nonPersonal: Item[] },
) {
  const sameOrigin =
    run.id === replied.id || (run.sessionId === replied.sessionId && run.request.approval?.approved === true);
  const personal = replied.request.origin.kind === "human";
  const direct = sameOrigin && personal;
  const prior: Item[] = [];
  let reply = start.reply,
    at = replied.createdAt;
  if (direct) {
    for (const entry of entries.slice(1)) {
      if (!entry.steer) break;
      prior.push(reply);
      ({ reply, at } = entry.steer);
    }
    while (prior.length && prior.at(-1)!.text === reply.text) {
      reply = prior.pop()!;
      at = entries[prior.length]!.steer?.at ?? replied.createdAt;
    }
  }
  const count = prior.length + 1;
  let checkedThrough = start.reply.seq;
  let interruptedOrder = false;
  return {
    ...start,
    reply,
    at,
    originalAt: replied.createdAt,
    personal,
    direct,
    text: reply.text!,
    nonPersonal,
    ...(prior.length ? { prior } : {}),
    sources: entries.slice(0, prior.length).map(({ text, steer }) => ({ text, at: steer?.at ?? replied.createdAt })),
    pending: timeline(entries, count),
    earlier: prior.some((item) => item.text !== reply.text) ? timeline(entries.slice(0, prior.length), 0) : "",
    async update(
      verified: Reply[],
      {
        evidence,
        interrupted,
        through,
        lastUserItem,
        nonPersonal: latest,
      }: {
        evidence: Reply[];
        through: number;
        lastUserItem: Item;
        interrupted: InterruptionCheck;
        nonPersonal: Item[];
      },
      {
        answer,
        intakeInterrupted,
        crossedSender,
      }: { answer: boolean; intakeInterrupted: boolean; crossedSender: boolean },
    ) {
      if (!isDeepStrictEqual(latest, nonPersonal)) return { why: "the steering history changed" } as const;
      const repeated = !answer && evidence.slice(count).every((entry) => entry.steer && entry.text === reply.text);
      interruptedOrder ||= evidence.length > count && (repeated ? crossedSender : intakeInterrupted);
      if (!interruptedOrder && evidence.length > count && through > checkedThrough) {
        const delivered = await interrupted(
          checkedThrough,
          answer ? start.reply.seq : reply.seq,
          answer ? replied.createdAt : at,
        );
        if (typeof delivered === "string") return { why: delivered } as const;
        interruptedOrder = delivered;
        if (!delivered) checkedThrough = Math.min(through, lastUserItem.seq);
      }
      if (interruptedOrder && !repeated) return { why: interruptedReply } as const;
      let i = 0;
      for (const previous of verified) {
        while (evidence[i]?.text === previous.text && evidence[i]?.id !== previous.id) i++;
        const current = evidence[i++];
        if (
          current?.id !== previous.id ||
          current.text !== previous.text ||
          (previous.confirmed && !current.confirmed) ||
          (previous.steer && !isDeepStrictEqual(current.steer, previous.steer))
        )
          return { why: "the recorded approval changed" } as const;
      }
      return { pending: timeline(evidence, i), interruptedOrder } as const;
    },
  };
}

function timeline(entries: Reply[], from: number) {
  const added = entries.slice(from);
  if (added.every((entry) => entry.text === entries[from - 1]?.text)) return "";
  const distinct = added.filter(
    (entry, i) => entry.text !== added[i - 1]?.text || entry.confirmed !== added[i - 1]?.confirmed,
  );
  return JSON.stringify(distinct.map(({ text, confirmed }) => ({ text, confirmed })));
}

export type ChatSignals = Pick<RunSignalStore, "chatSignals" | "steerReceipts">;

export function matchesUpdate(input: ChatInput, item: Pick<Item, "author" | "text" | "createdAt">, replied: Run) {
  if (
    input.attachments ||
    !samePerson(input.actorId, item.author) ||
    input.text !== item.text ||
    !(input.createdAt <= item.createdAt && item.createdAt <= Date.now())
  )
    return false;
  if (input.threadRef !== replied.sessionId || input.conversationKind !== replied.request.conversation.kind)
    return false;
  if (input.kind === "done") return samePerson(input.actorId, replied.request.actor.id);
  if (input.kind !== "steer" || !input.consumed || input.queuedRunId) return false;
  if (input.origin?.kind === "automation") return !input.origin.mixedAmbientBatch;
  return (
    isSessionTurn(input) ||
    !!input.botActor ||
    (input.isApproval && samePerson(input.actorId, replied.request.actor.id))
  );
}

export async function followUps(
  tenant: Tenant,
  { signals, sessions }: { signals: ChatSignals; sessions: Pick<SessionStore, "getItems"> },
  { sessionId, reply }: History,
  run: Run,
  replied: Run,
  window: HistoryWindow,
): Promise<
  | {
      evidence: Reply[];
      nonPersonal: Item[];
      inputs: ChatInput[];
      lastUserItem: Item;
      completed: Record<string, number>;
      through: number;
      interrupted: InterruptionCheck;
    }
  | { why: string; stopped?: true }
> {
  const { actor, conversation, text } = replied.request;
  const receipt = (item: Item) => ({
    message: item,
    kind: item.kind,
    seq: item.seq,
    turnId: item.turnId,
    author: item.author,
    speaker: typedBy(item),
    ts: messageTs(item),
    attachments: hasChatAttachments(item),
    text: item.text,
  });
  const recorded: ReturnType<typeof receipt>[] = [];
  const nonPersonal: Item[] = [];
  const byTurn = new Map<string, ReturnType<typeof receipt>>();
  let lastUserItem: Item | undefined, original: Item | undefined;
  for (let beforeSeq: number | undefined; ;) {
    const page = await readHistory(window, () =>
      sessions.getItems(sessionId, {
        evidenceTenant: tenant,
        sinceSeq: reply.seq,
        signal: window.signal,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        messagesOnly: "followUps",
        limit: CHAT_PAGE,
      }),
    );
    if (!page) return expired;
    const first = page[0]?.seq;
    if (first === undefined || (beforeSeq !== undefined && first >= beforeSeq))
      return { why: "Incomplete follow-up evidence" };
    if (page.some((item) => !isUserItem(item))) return { why: "the conversation changed after the reply" };
    lastUserItem ??= page.at(-1);
    for (const item of page.reverse()) {
      if (!spoke(item)) continue;
      if (item.seq === reply.seq) original = item;
      else if (item.kind === "SteeringMessage") recorded.push(receipt(item));
      else if (!item.turnId || byTurn.has(item.turnId)) return { why: "a later turn has ambiguous messages" };
      else byTurn.set(item.turnId, receipt(item));
    }
    if (first === reply.seq) break;
    if (page.length < CHAT_PAGE) return { why: "Missing original message" };
    beforeSeq = first;
  }
  recorded.reverse();
  if (
    original?.kind !== "UserMessage" ||
    original.turnId !== replied.id ||
    original.seq !== replied.turnUserSeq ||
    !samePerson(typedBy(original), actor.id) ||
    (original.author != null && !samePerson(original.author, actor.id)) ||
    !original.text ||
    original.text !== text ||
    !isDeepStrictEqual(original, reply)
  )
    return { why: "the recorded reply does not match the person's original message" };
  const runIds = [replied.id, run.id],
    threadRefs = [replied.sessionId, run.sessionId];
  const completed = Object.fromEntries(Array.from(byTurn, ([id, item]) => [id, item.seq]));
  const inputs = await readHistory(window, () =>
    signals.chatSignals(tenant, runIds, threadRefs, completed, window.signal),
  );
  if (!inputs) return expired;
  const replies: (Reply & { at: number; queue: bigint | null })[] = [];
  let through = reply.seq;
  let index = 0;
  let lastRecordedAt = 0;
  const active = new Map(inputs.filter((i) => i.kind === "pending" || i.kind === "running").map((i) => [i.runId, i]));
  const replays = new Map<string, ChatInput>();
  for (const input of inputs) {
    const { kind, runId, ts, origin, replayedTo } = input;
    const target = active.get(runId);
    if (kind === "abort") {
      if (input.botRunsOnly === true && target?.botActor === true) continue;
      if (
        target?.origin &&
        runStarter(target, false) !== "person" &&
        input.scope === "run" &&
        input.reason === PARENT_INTERRUPT
      )
        continue;
      if (input.reason === USER_STOP || input.reason === USER_STOP_ALL) return { why: input.reason, stopped: true };
      return { why: "the run was stopped" };
    }
    if (kind === "unknown") return { why: "unverified steering receipt" };
    const item = kind === "done" ? byTurn.get(runId) : recorded[index];
    const saved = item && (kind === "done" || (ts && item.ts === ts));
    if (kind === "done") {
      if (!item || input.text !== item.text) return { why: "a later message does not match its completed turn" };
      byTurn.delete(runId);
    } else if (saved) {
      if (item.kind !== "SteeringMessage" || runId !== item.turnId || input.text !== item.text)
        return { why: "a later message does not match its steering receipt" };
      index++;
    }
    if (origin?.kind === "automation" && origin.mixedAmbientBatch)
      return { why: "an ambient batch contains both bot and personal messages" };
    const personal =
      !input.isApproval &&
      !isSessionTurn(input) &&
      !(input.botActor && origin?.kind !== "ambient") &&
      (!origin || runStarter(input, false) === "person");
    if (saved && (kind === "done" || personal) && item.author != null && !samePerson(item.author, actor.id))
      return { why: "the recorded follow-up author does not match" };
    const confirmed = !!saved && origin?.kind !== "ambient" && !input.queuedRunId;
    if (saved && kind === "steer" && (!personal || confirmed)) {
      if (input.createdAt < lastRecordedAt) return { why: "submission and delivery order disagree" };
      lastRecordedAt = input.createdAt;
    }
    const timely =
      item &&
      input.createdAt >= replied.createdAt &&
      input.createdAt <= item.message.createdAt &&
      item.message.createdAt <= Date.now();
    if (!personal) {
      if (saved) {
        if (!timely || !matchesUpdate(input, item.message, replied))
          return { why: "the recorded update does not match its receipt or sender" };
        nonPersonal.push(item.message);
      }
      continue;
    }
    if (kind === "running") return { why: "another personal turn is running in this conversation" };
    if (!origin || !answersPersonInChat({ ...input, origin }, input.conversationKind))
      return { why: "a follow-up is not an addressed chat reply" };
    if (!samePerson(input.actorId, actor.id) || (saved && !samePerson(item.speaker, actor.id)))
      return { why: "a different person replied" };
    if (input.threadRef !== conversation.threadRef || input.conversationKind !== conversation.kind)
      return { why: "the follow-up is from another conversation" };
    if (!input.text || (kind === "steer" && !ts)) return { why: "missing chat identity or text" };
    if (input.attachments || (saved && item.attachments)) return { why: "the reply has attachments" };
    const queuedSteer =
      kind === "steer" &&
      target?.kind === "pending" &&
      samePerson(target.actorId, actor.id) &&
      target.threadRef === conversation.threadRef &&
      input.pending &&
      !saved;
    if (
      kind === "steer" &&
      !queuedSteer &&
      !((saved || replayedTo) && Object.hasOwn(completed, runId)) &&
      runId !== replied.id &&
      (runId !== run.id || run.sessionId !== replied.sessionId)
    )
      return { why: "a person intervened in a different turn" };
    if (kind === "steer" && !queuedSteer && !replayedTo && !saved && (item || !input.pending))
      return { why: "chat replies and steering receipts disagree on order" };
    const queuedId = kind === "pending" || kind === "done" ? runId : input.queuedRunId;
    const queue = queuedId && input.queuedSeq ? BigInt(input.queuedSeq) : null;
    if (queuedId && !queue) return { why: "the reply has no verified queue position" };
    const replay = queuedId && replays.get(queuedId);
    if (replayedTo) {
      if (saved || input.pending || replays.has(replayedTo)) return { why: "ambiguous replay receipt" };
      replays.set(replayedTo, input);
    }
    if (queuedId && replay) {
      if (replay.text !== input.text || replay.surface !== input.surface)
        return { why: "the replay does not match its queued reply" };
      replays.delete(queuedId);
      continue;
    }
    through = Math.max(through, saved ? item.seq : Number.MAX_SAFE_INTEGER);
    const id = queuedId ? `queue:${queuedId}` : JSON.stringify([runId, ts]);
    const steer =
      confirmed &&
      item?.kind === "SteeringMessage" &&
      kind === "steer" &&
      input.consumed &&
      runId === replied.id &&
      origin.kind === "human" &&
      input.surface === replied.request.surface &&
      timely
        ? { reply: item.message, at: input.createdAt }
        : undefined;
    replies.push({ id, text: input.text, at: input.createdAt, confirmed, queue, ...(steer ? { steer } : {}) });
  }
  if (replays.size) return { why: "a replay has no verified personal turn" };
  if (byTurn.size) return { why: "a later message has no matching completed turn" };
  if (index !== recorded.length) return { why: "a later chat message has no steering receipt" };
  replies.sort(
    (a, b) =>
      a.at - b.at ||
      (a.queue === null || b.queue === null
        ? Number(a.queue === null) - Number(b.queue === null)
        : Number(a.queue - b.queue)),
  );
  replies.unshift({ id: original.turnId, text: original.text, at: replied.createdAt, confirmed: true, queue: null });
  const evidence = replies.map(({ at: _at, queue: _queue, ...message }) => message);
  const interrupted: InterruptionCheck = async (seq, replySeq, at) => {
    if (nonPersonal.some((item) => item.seq > replySeq && item.seq < through && !samePerson(item.author, actor.id)))
      return true;
    const project = backwardMessages(through);
    for (let beforeSeq = through; beforeSeq > seq + 1;) {
      const page = await readHistory(window, () =>
        sessions.getItems(sessionId, {
          evidenceTenant: tenant,
          sinceSeq: seq + 1,
          beforeSeq,
          messagesOnly: "chat",
          limit: CHAT_PAGE,
          signal: window.signal,
        }),
      );
      if (!page) return expired.why;
      const done = page.length < CHAT_PAGE || page[0]!.seq === seq + 1;
      if (interveningDelivery(project(page, done), replySeq, at)) return true;
      if (done) break;
      if (page[0]!.seq >= beforeSeq) return "Incomplete follow-up evidence";
      beforeSeq = page[0]!.seq;
    }
    return false;
  };
  return { evidence, nonPersonal, inputs, lastUserItem: lastUserItem!, completed, through, interrupted };
}
