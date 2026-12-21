import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, ChatInputSelector, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";

const CHAT_PAGE = 50;
const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

export async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
  renderPost: (text: string) => string = (text) => text,
  registeredTurn?: { id: string; start: number },
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await sessions.getByThread(sessionId);
  if (!session) return { why: "the original conversation is unavailable" } as const;
  const [reply] = await sessions.getItems(session.id, { turnId: id, seqs: [turnUserSeq], messagesOnly: true });
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  const overflow = { why: "the question exceeds one verifiable chat page; ask again in live chat" } as const;
  const items: Item[] = [];
  const include = async (page: Item[]) => {
    const resultsFor = [...new Set(page.flatMap((item) => (item.kind === "ToolCall" ? [item.callId] : [])))];
    const results = resultsFor.length
      ? await sessions.getItems(session.id, {
          resultsFor,
          sinceSeq: page[0]!.seq,
          beforeSeq: reply.seq,
          ...(registeredTurn ? { limit: CHAT_PAGE + 1 } : {}),
        })
      : [];
    if (registeredTurn && results.length > CHAT_PAGE) return null;
    items.unshift(...page, ...results);
    if (results.length) items.sort((a, b) => a.seq - b.seq);
    return visibleMessages(items);
  };
  for (let beforeSeq = reply.seq, span = CHAT_PAGE; ;) {
    const sinceSeq = registeredTurn?.start ?? Math.max(0, beforeSeq - span);
    const page = await sessions.getItems(session.id, {
      sinceSeq,
      beforeSeq,
      limit: registeredTurn ? CHAT_PAGE + 1 : CHAT_PAGE,
      messagesOnly: "chat",
    });
    if (page.length > CHAT_PAGE) return overflow;
    const startSeq = page.length === CHAT_PAGE ? page[0]!.seq : sinceSeq;
    let shown = await include(page);
    if (!shown) return overflow;
    const questionRunId = shown.findLast(
      (message) => message.role === "assistant" && (!registeredTurn || message.turnId === registeredTurn.id),
    )?.turnId;
    if (questionRunId) {
      if (!registeredTurn && startSeq > 0) {
        const earlier = await sessions.getItems(session.id, {
          turnId: questionRunId,
          beforeSeq: startSeq,
          messagesOnly: "chat",
        });
        if (earlier.length) shown = await include(earlier);
        if (!shown) return overflow;
      }
      const start = shown.findIndex((message) => message.turnId === questionRunId && message.role === "assistant");
      if (start < 0) return { why: "the question disappeared when reading the full turn" } as const;
      const context = shown.slice(start);
      const lines = context.map((message) => ({
        seq: message.seq,
        role: message.role,
        text: message.role === "assistant" ? `QM: ${renderPost(message.text)}` : `Person: ${message.text}`,
      }));
      return {
        lines,
        text: lines.map((line) => line.text).join("\n\n"),
        questionRunId,
        posts: context
          .slice(context.findLastIndex((m) => m.role === "user") + 1)
          .filter((m) => m.turnId === questionRunId),
        sessionId: session.id,
        reply,
      };
    }
    if (!startSeq || registeredTurn) return { why: "no visible merge question or status precedes the reply" } as const;
    beforeSeq = startSeq;
    if (!page.length) span *= 2;
  }
}

export type ChatSignals = Pick<RunSignalStore, "chatSignals">;

interface Reply {
  id: string;
  text: string;
  confirmed: boolean;
}

function distinct(entries: Reply[]) {
  return entries.filter(
    (entry, i) => entry.text !== entries[i - 1]?.text || entry.confirmed !== entries[i - 1]?.confirmed,
  );
}

export function followUpTimeline(entries: Reply[], from: number) {
  const added = entries.slice(from);
  if (added.every((entry) => entry.text === entries[from - 1]?.text)) return "";
  return JSON.stringify(distinct(added).map(({ text, confirmed }) => ({ text, confirmed })));
}

export async function followUps(
  tenant: Tenant,
  { signals, sessions }: { signals: ChatSignals; sessions: Pick<SessionStore, "getItems"> },
  { sessionId, reply }: { sessionId: string; reply: Item },
  run: Run,
  replied: Run,
  {
    signal,
    phase,
    watch,
  }: {
    signal?: AbortSignal;
    phase?: "judge" | "claim";
    watch?: Extract<ChatInputSelector, { kind: "watch" }> | undefined;
  } = {},
): Promise<
  | { evidence: Reply[]; inputs: ChatInput[]; lastUserItem: Item; selector: ChatInputSelector }
  | { why: string; stopped?: true }
> {
  const { actor, conversation, text } = replied.request;
  const pages: Item[][] = [];
  let lastUserItem: Item | undefined;
  for (let beforeSeq: number | undefined; ;) {
    signal?.throwIfAborted();
    const page = await sessions.getItems(sessionId, {
      sinceSeq: reply.seq,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      messagesOnly: "user",
      limit: watch ? 1 : CHAT_PAGE,
    });
    if (watch && page.at(-1)?.seq !== reply.seq) return { why: "the original reply has follow-ups" };
    const first = page[0]?.seq;
    if (first === undefined || (beforeSeq !== undefined && first >= beforeSeq))
      return { why: "Incomplete follow-up evidence" };
    lastUserItem ??= page.at(-1);
    pages.push(page.filter(spoke));
    if (first === reply.seq) break;
    if (page.length < CHAT_PAGE) return { why: "Missing original message" };
    beforeSeq = first;
  }
  const [original, ...later] = pages.reverse().flat();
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
  if (watch) {
    const selector = { ...watch, since: Math.min(watch.since, replied.createdAt) };
    const inputs = phase === "claim" ? [] : await signals.chatSignals(tenant, runIds, threadRefs, selector);
    const interruption = inputs[0];
    if (interruption)
      return {
        why: `the watch conversation was interrupted by ${interruption.kind} input at ${interruption.createdAt}`,
      };
    return {
      evidence: [{ id: original.turnId, text: original.text, confirmed: true }],
      inputs,
      lastUserItem: original,
      selector,
    };
  }
  const recorded = later.filter((item) => item.kind === "SteeringMessage");
  const turns = later.filter((item) => item.kind === "UserMessage");
  const byTurn = new Map(turns.map((item) => [item.turnId, item]));
  if (byTurn.has(null) || byTurn.size !== turns.length) return { why: "a later turn has ambiguous messages" };
  const completed = Object.fromEntries(turns.map((item) => [item.turnId, item.seq]));
  const selector: ChatInputSelector = { kind: "live", completed };
  const inputs = await signals.chatSignals(tenant, runIds, threadRefs, selector);
  const replies: (Reply & { at: number; queue: bigint | null })[] = [];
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
    const saved = item && (kind === "done" || (ts && messageTs(item) === ts));
    if (kind === "done") {
      if (!item || input.text !== item.text || (item.author != null && !samePerson(item.author, actor.id)))
        return { why: "a later message does not match its completed turn" };
      byTurn.delete(runId);
    } else if (saved) {
      if (item.kind !== "SteeringMessage" || runId !== item.turnId || input.text !== item.text)
        return { why: "a later message does not match its steering receipt" };
      index++;
    }
    if (input.isApproval || isSessionTurn(input)) continue;
    if (origin?.kind === "automation" && origin.mixedAmbientBatch)
      return { why: "an ambient batch contains both bot and personal messages" };
    if ((input.botActor && origin?.kind !== "ambient") || (origin && runStarter(input, false) !== "person")) continue;
    if (kind === "running") return { why: "another personal turn is running in this conversation" };
    if (!origin || !answersPersonInChat({ ...input, origin }, input.conversationKind))
      return { why: "a follow-up is not an addressed chat reply" };
    if (!samePerson(input.actorId, actor.id) || (saved && !samePerson(typedBy(item), actor.id)))
      return { why: "a different person replied" };
    if (input.threadRef !== conversation.threadRef || input.conversationKind !== conversation.kind)
      return { why: "the follow-up is from another conversation" };
    if (!input.text || (kind === "steer" && !ts)) return { why: "missing chat identity or text" };
    const files = saved ? item.body.attachments : null;
    if (input.attachments || (files != null && (!Array.isArray(files) || files.length)))
      return { why: "the reply has attachments" };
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
    const confirmed = !!saved && origin.kind !== "ambient" && !input.queuedRunId;
    if (confirmed && kind === "steer") {
      if (input.createdAt < lastRecordedAt) return { why: "submission and delivery order disagree" };
      lastRecordedAt = input.createdAt;
    }
    const id = queuedId ? `queue:${queuedId}` : JSON.stringify([runId, ts]);
    replies.push({ id, text: input.text, at: input.createdAt, confirmed, queue });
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
  const evidence = replies.map(({ id, text, confirmed }) => ({ id, text, confirmed }));
  return { evidence, inputs, lastUserItem: lastUserItem!, selector };
}
