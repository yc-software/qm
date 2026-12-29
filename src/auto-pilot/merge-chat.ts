import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, PERSON_STOPS } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";

const CHAT_PAGE = 50;
const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

async function postResults(
  sessions: Pick<SessionStore, "getItems">,
  sessionId: string,
  page: Item[],
  beforeSeq?: number,
) {
  const resultsFor = page.flatMap((item) => (item.kind === "ToolCall" ? [item.callId] : []));
  if (!resultsFor.length) return [];
  const range = beforeSeq === undefined ? {} : { beforeSeq };
  return sessions.getItems(sessionId, { resultsFor, sinceSeq: page[0]!.seq, ...range });
}

type Asked = { actor: { id: string }; threadRef: string };

export const hasFiles = ({ body: { attachments } }: Item) =>
  attachments != null && (!Array.isArray(attachments) || attachments.length > 0);

function stopIn(inputs: ChatInput[]): { why: string; stopped?: true } | undefined {
  for (const { kind, runId, scope, reason, botRunsOnly } of inputs) {
    if (kind !== "abort") continue;
    const target = inputs.find((i) => i.runId === runId && (i.kind === "pending" || i.kind === "running"));
    if (botRunsOnly === true && target?.botActor === true) continue;
    const automated = target?.origin && runStarter(target, false) !== "person";
    if (automated && scope === "run" && reason === PARENT_INTERRUPT) continue;
    if (PERSON_STOPS.includes(reason ?? "")) return { why: `the work was stopped ${reason}`, stopped: true };
    return { why: "the run was stopped" };
  }
}

export async function ownWordsBefore(
  tenant: Tenant,
  signals: ChatSignals,
  items: Item[],
  { actor, threadRef }: Asked,
): Promise<{ text: string; dropped?: string; stopped?: string }> {
  const said = items.filter(spoke);
  if (!said.length) return { text: "" };
  const lines = visibleMessages(items).map(({ role, text }) => [role === "assistant" ? "QM" : "person", text]);
  const text = JSON.stringify(lines);
  let stopped: string | undefined;
  const drop = (dropped: string) => ({ text: "", dropped, ...(stopped ? { stopped } : {}) });
  for (const turn of new Set(said.map((item) => item.turnId))) {
    if (!turn) return drop("one has no recorded turn");
    if (stopIn(await signals.chatSignals(tenant, [turn, turn], [threadRef, threadRef]))) stopped = text;
    if (stopped) break;
  }
  if (!said.every((item) => samePerson(typedBy(item), actor.id))) return drop("someone else also spoke");
  if (said.some(hasFiles)) return drop("one has attachments");
  return stopped ? drop("work was stopped after them") : { text };
}

export async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await sessions.getByThread(sessionId);
  if (!session) return { why: "the original conversation is unavailable" } as const;
  const [reply] = await sessions.getItems(session.id, { turnId: id, seqs: [turnUserSeq], messagesOnly: true });
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  const items: Item[] = [];
  const include = async (page: Item[]) => {
    const results = await postResults(sessions, session.id, page, reply.seq);
    items.unshift(...page, ...results);
    if (results.length) items.sort((a, b) => a.seq - b.seq);
    return visibleMessages(items);
  };
  for (let beforeSeq = reply.seq, span = CHAT_PAGE; ;) {
    const sinceSeq = Math.max(0, beforeSeq - span);
    const page = await sessions.getItems(session.id, { sinceSeq, beforeSeq, limit: CHAT_PAGE, messagesOnly: "chat" });
    const startSeq = page.length === CHAT_PAGE ? page[0]!.seq : sinceSeq;
    let shown = await include(page);
    const questionRunId = shown.findLast((message) => message.role === "assistant")?.turnId;
    if (questionRunId) {
      if (startSeq > 0) {
        const earlier = await sessions.getItems(session.id, {
          turnId: questionRunId,
          beforeSeq: startSeq,
          messagesOnly: "chat",
        });
        if (earlier.length) shown = await include(earlier);
      }
      const start = shown.findIndex((message) => message.turnId === questionRunId && message.role === "assistant");
      if (start < 0) return { why: "the question disappeared when reading the full turn" } as const;
      const context = shown.slice(start);
      return {
        text: context
          .map((message) => `${message.role === "assistant" ? "QM" : "Person"}: ${message.text}`)
          .join("\n\n"),
        items,
        questionRunId,
        posts: context
          .slice(context.findLastIndex((m) => m.role === "user") + 1)
          .filter((m) => m.turnId === questionRunId),
        sessionId: session.id,
        reply,
      };
    }
    if (!startSeq) return { text: "", items, posts: [], sessionId: session.id, reply };
    beforeSeq = startSeq;
    if (!page.length) span *= 2;
  }
}

export type ChatSignals = Pick<RunSignalStore, "chatSignals">;

interface Reply {
  id: string;
  text: string;
  confirmed: boolean;
  at: number;
}

export async function followUpTimeline(
  sessions: Pick<SessionStore, "getItems">,
  reply: Item,
  { evidence, userItems }: { evidence: Reply[]; userItems: Item[] },
) {
  const added = evidence.slice(1).map(({ text, at }) => ({ from: "person", text, at }));
  const pages: Item[][] = [];
  for (let beforeSeq: number | undefined; ;) {
    const page = await sessions.getItems(reply.sessionId, {
      sinceSeq: reply.seq + 1,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      createdThrough: added.at(-1)!.at,
      messagesOnly: "assistant",
      limit: CHAT_PAGE,
    });
    pages.push(page);
    if (page.length < CHAT_PAGE) break;
    beforeSeq = page[0]!.seq;
  }
  const chat = pages.reverse().flat();
  const results = await postResults(sessions, reply.sessionId, chat);
  const posts = visibleMessages([...userItems, ...chat, ...results].sort((a, b) => a.seq - b.seq))
    .filter(({ role }) => role === "assistant")
    .map(({ text, createdAt }) => ({ from: "QM", text, at: createdAt }));
  return JSON.stringify([...posts, ...added].sort((a, b) => a.at - b.at).map(({ from, text }) => [from, text]));
}

export async function followUps(
  tenant: Tenant,
  { signals, sessions }: { signals: ChatSignals; sessions: Pick<SessionStore, "getItems"> },
  { sessionId, reply }: { sessionId: string; reply: Item },
  run: Run,
  replied: Run,
  signal?: AbortSignal,
): Promise<
  | { evidence: Reply[]; userItems: Item[]; inputs: ChatInput[]; lastUserItem: Item; completed: Record<string, number> }
  | { why: string; stopped?: true; running?: true }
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
    pages.push(page);
    if (first === reply.seq) break;
    if (page.length < CHAT_PAGE) return { why: "Missing original message" };
    beforeSeq = first;
  }
  const userItems = pages.reverse().flat();
  const [original, ...later] = userItems.filter(spoke);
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
  const stop = stopIn(inputs);
  if (stop) return stop;
  const replies: (Reply & { queue: bigint | null })[] = [];
  let index = 0;
  let lastRecordedAt = 0;
  const active = new Map(inputs.filter((i) => i.kind === "pending" || i.kind === "running").map((i) => [i.runId, i]));
  const replays = new Map<string, ChatInput>();
  for (const input of inputs) {
    const { runId, ts, origin, replayedTo } = input;
    const kind = input.kind === "running" && runId === run.id ? "done" : input.kind;
    const target = active.get(runId);
    if (kind === "abort") continue;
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
    if (kind === "running") return { why: "another personal turn is running in this conversation", running: true };
    if (!origin || !answersPersonInChat({ ...input, origin }, input.conversationKind))
      return { why: "a follow-up is not an addressed chat reply" };
    if (!samePerson(input.actorId, actor.id) || (saved && !samePerson(typedBy(item), actor.id)))
      return { why: "a different person replied" };
    if (input.threadRef !== conversation.threadRef || input.conversationKind !== conversation.kind)
      return { why: "the follow-up is from another conversation" };
    if (!input.text || (kind === "steer" && !ts)) return { why: "missing chat identity or text" };
    if (input.attachments || (saved && hasFiles(item))) return { why: "the reply has attachments" };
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
  const evidence = replies.map(({ id, text, confirmed, at }) => ({ id, text, confirmed, at }));
  return { evidence, userItems, inputs, lastUserItem: lastUserItem!, completed };
}
