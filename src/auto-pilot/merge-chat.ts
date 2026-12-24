import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isAgentReply, isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";

const CHAT_PAGE = 50;
const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

export async function recordedReply(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await sessions.getByThread(sessionId);
  if (!session) return { why: "the original conversation is unavailable" } as const;
  const [reply] = await sessions.getItems(session.id, { turnId: id, seqs: [turnUserSeq], messagesOnly: true });
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  return { sessionId: session.id, reply } as const;
}

export async function chatBefore(
  sessions: Pick<SessionStore, "getItems">,
  { sessionId, reply }: { sessionId: string; reply: Item },
  { budget = HISTORY_BUDGET_DEFAULT_TOKENS, deadline }: { budget?: number; deadline?: number } = {},
) {
  const speaker = typedBy(reply);
  const otherSpeaker = (item: Item) =>
    speaker &&
    spoke(item) &&
    (!samePerson(typedBy(item), speaker) || (item.author != null && !samePerson(item.author, speaker)));
  const blocks: ReturnType<typeof visibleMessages>[] = [];
  const tooLong = { why: "the conversation exceeds the policy model's history budget" } as const;
  let remaining = budget,
    receiptEnd = reply.seq;
  let pending: Item | undefined;
  let remainingRows = budget;
  for (let beforeSeq = reply.seq, limit = CHAT_PAGE; ;) {
    if (remainingRows <= 0)
      return {
        why: `approval history budget of ${budget} records exhausted before the conversation was verified`,
      } as const;
    if (deadline !== undefined && Date.now() >= deadline)
      return { why: "the submission deadline elapsed while checking history" } as const;
    const page = await sessions.getItems(sessionId, {
      beforeSeq,
      sinceClear: true,
      messagesOnly: "chat",
      limit,
    });
    const first = page[0]?.seq;
    if (first !== undefined && first >= beforeSeq) return { why: "the conversation history is incomplete" } as const;
    const boundary = page.findLastIndex(otherSpeaker);
    const done = boundary >= 0 || page.length < limit;
    const part = page.slice(boundary + 1);
    const resultsFor = part.flatMap((item) => (item.kind === "ToolCall" ? [item.callId] : []));
    if (resultsFor.length) {
      const results = await sessions.getItems(sessionId, {
        resultsFor,
        sinceSeq: part[0]!.seq,
        beforeSeq: receiptEnd,
        limit: resultsFor.length + 1,
      });
      if (results.length > resultsFor.length || new Set(results.map((r) => r.callId)).size !== results.length)
        return { why: "the status has conflicting delivery receipts" } as const;
      part.push(...results);
    }
    remainingRows -= part.length;
    if (pending) part.push(pending);
    part.sort((a, b) => a.seq - b.seq);
    const reset = part.findIndex((item) => isUserItem(item) || isAgentReply(item));
    const head = part[reset];
    if (head) receiptEnd = head.seq;
    pending = !done && head && isAgentReply(head) && !visibleMessages(part.slice(0, reset)).length ? head : undefined;
    const shown = visibleMessages(pending ? part.slice(reset + 1) : part);
    for (const message of shown) {
      remaining -= countTokensUntilOverBudget(message.text, remaining);
      if (remaining < 0) return tooLong;
    }
    if (shown.length) blocks.push(shown);
    if (done || first === undefined) break;
    limit = shown.length ? CHAT_PAGE : Math.min(remainingRows, limit * 2);
    beforeSeq = first;
  }
  const context = blocks.reverse().flat();
  const questionRunId = context.findLast((message) => message.role === "assistant")?.turnId ?? reply.turnId!;
  let opening = 0;
  const dialogue = context.map((m, index) => {
    if (m.role === "user" && m.turnId) opening = index;
    return { ...m, opening };
  });
  const format = (messages: typeof dialogue) =>
    messages.map((m) => `${m.role === "assistant" ? "QM" : "Person"}: ${m.text}`).join("\n\n");
  const focus = (reports: ReadonlySet<number>, latest: number) => {
    const keep = (m: (typeof dialogue)[number]) => m.opening >= latest || reports.has(m.opening);
    return {
      earlier: format(dialogue.filter((m) => m.role === "user" && !keep(m))),
      text: format(dialogue.filter(keep)),
    };
  };
  const text = format(dialogue);
  if (countTokensUntilOverBudget(text, budget) > budget) return tooLong;
  return {
    text,
    focus,
    questionRunId,
    posts: dialogue.filter((m) => m.role === "assistant"),
  };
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
  signal?: AbortSignal,
): Promise<
  | { evidence: Reply[]; inputs: ChatInput[]; lastUserItem: Item; completed: Record<string, number> }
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
      limit: CHAT_PAGE,
    });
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
  const recorded = later.filter((item) => item.kind === "SteeringMessage");
  const turns = later.filter((item) => item.kind === "UserMessage");
  const byTurn = new Map(turns.map((item) => [item.turnId, item]));
  if (byTurn.has(null) || byTurn.size !== turns.length) return { why: "a later turn has ambiguous messages" };
  const completed = Object.fromEntries(turns.map((item) => [item.turnId, item.seq]));
  const inputs = await signals.chatSignals(tenant, runIds, threadRefs, completed);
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
  const evidence = replies.map(({ at: _at, queue: _queue, ...message }) => message);
  return { evidence, inputs, lastUserItem: lastUserItem!, completed };
}
