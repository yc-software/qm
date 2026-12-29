import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { shownText, visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";

const CHAT_PAGE = 50;
const speaker = (own: boolean) => (own ? "person" : "someone else");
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
      const own = (speakerId?: string) => samePerson(speakerId, typedBy(reply));
      const text = context
        .map(({ role, speakerId, text }) => {
          if (role === "assistant") return `QM: ${text}`;
          return `${own(speakerId) ? "Person" : "Someone else"}: ${text}`;
        })
        .join("\n\n");
      return {
        text,
        questionRunId,
        posts: context
          .slice(context.findLastIndex((m) => m.role === "user" && own(m.speakerId)) + 1)
          .filter((m) => m.turnId === questionRunId),
        sessionId: session.id,
        reply,
      };
    }
    if (!startSeq) return { why: "no visible merge question or status precedes the reply" } as const;
    beforeSeq = startSeq;
    if (!page.length) span *= 2;
  }
}

export type ChatSignals = Pick<RunSignalStore, "chatSignals">;

interface Reply {
  id: string;
  text: string;
  from: ReturnType<typeof speaker>;
  confirmed: boolean;
  at: number;
}

export async function followUpTimelines(
  sessions: Pick<SessionStore, "getItems">,
  reply: Item,
  { evidence, userItems }: { evidence: Reply[]; userItems: Item[] },
) {
  const own = evidence.filter(({ from }) => from === "person");
  const views = [own, ...(own.length < evidence.length ? [evidence] : [])].filter((view) => view.length > 1);
  const pages: Item[][] = [];
  for (let beforeSeq: number | undefined; ;) {
    const page = await sessions.getItems(reply.sessionId, {
      sinceSeq: reply.seq + 1,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      createdThrough: evidence.at(-1)!.at,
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
  return views.map((view) => {
    const seen = [...posts.filter(({ at }) => at <= view.at(-1)!.at), ...view.slice(1)];
    return JSON.stringify(seen.sort((a, b) => a.at - b.at).map(({ from, text }) => [from, text]));
  });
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
  | { why: string; stopped?: true }
> {
  const { actor, conversation, text, envelopeWrapped } = replied.request;
  const displayText = replied.request.displayText ?? (envelopeWrapped ? "" : text);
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
    !displayText ||
    original.text !== text ||
    shownText(original) !== displayText ||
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
  const replies: (Reply & { queue: bigint | null })[] = [];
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
      if (!item || input.text !== shownText(item) || (item.author != null && !samePerson(item.author, input.actorId)))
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
    if (!input.actorId) return { why: "a later message has no verified sender" };
    const own = samePerson(input.actorId, actor.id);
    if (!own && conversation.kind === "dm") return { why: "a different person replied" };
    if (!origin || !answersPersonInChat({ ...input, origin }, input.conversationKind))
      return { why: "a follow-up is not an addressed chat reply" };
    if (saved && !samePerson(typedBy(item), input.actorId)) return { why: "a later message does not match its sender" };
    if (input.threadRef !== conversation.threadRef || input.conversationKind !== conversation.kind)
      return { why: "the follow-up is from another conversation" };
    const text = input.envelopeWrapped ? input.displayText : input.text;
    if (!text || (kind === "steer" && !ts)) return { why: "missing chat identity or text" };
    const files = saved ? item.body.attachments : null;
    if (input.attachments || (files != null && (!Array.isArray(files) || files.length)))
      return { why: "the reply has attachments" };
    const queuedSteer =
      kind === "steer" &&
      target?.kind === "pending" &&
      samePerson(target.actorId, input.actorId) &&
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
    const queuedId = kind === "steer" ? input.queuedRunId : runId;
    const queue = queuedId && input.queuedSeq ? BigInt(input.queuedSeq) : null;
    if (queuedId && !queue) return { why: "the reply has no verified queue position" };
    const replay = queuedId && replays.get(queuedId);
    if (replayedTo) {
      if (saved || input.pending || replays.has(replayedTo)) return { why: "ambiguous replay receipt" };
      replays.set(replayedTo, input);
    }
    if (queuedId && replay) {
      if (replay.text !== input.text || replay.surface !== input.surface || !samePerson(replay.actorId, input.actorId))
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
    replies.push({ id, text, from: speaker(own), at: input.createdAt, confirmed, queue });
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
  replies.unshift({
    id: original.turnId,
    text: displayText,
    from: speaker(true),
    at: replied.createdAt,
    confirmed: true,
    queue: null,
  });
  const evidence = replies.map(({ queue: _queue, ...said }) => said);
  return { evidence, userItems, inputs, lastUserItem: lastUserItem!, completed };
}
