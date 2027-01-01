import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter, typedText } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore, UnansweredBoundary } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isAgentReply, isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { closesPosts, postFailed, visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";

const CHAT_PAGE = 50;
const speaker = (own: boolean) => (own ? "person" : "someone else");
const LABEL = { QM: "QM", person: "Person", "someone else": "Someone else" };
type Said = { from: keyof typeof LABEL; text: string; at: number };
const quote = (said: Said[]) => said.map(({ from, text }) => `${LABEL[from]}: ${text}`).join("\n\n");
const storedText = ({ text, body }: Item, { envelopeWrapped }: { envelopeWrapped?: boolean }) =>
  typedText({ envelopeWrapped, text, displayText: typeof body.display === "string" ? body.display : "" });
const mixed = ({ origin }: Pick<ChatInput, "origin">) => origin?.kind === "automation" && !!origin.mixedAmbientBatch;
const personal = (input: Parameters<typeof runStarter>[0] & Pick<ChatInput, "botActor">) =>
  !(input.botActor && input.origin?.kind !== "ambient") && (!input.origin || runStarter(input, false) === "person");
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

const saidBy = (messages: ReturnType<typeof visibleMessages>, person: string | null | undefined) =>
  messages.map((m) => {
    const from: Said["from"] = m.role === "assistant" ? "QM" : speaker(samePerson(m.speakerId, person));
    return { ...m, from, at: m.createdAt };
  });

export async function recordedMessage(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await sessions.getByThread(sessionId);
  if (!session) return { why: "the original conversation is unavailable" } as const;
  const [reply] = await sessions.getItems(session.id, { turnId: id, seqs: [turnUserSeq], messagesOnly: true });
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  return { session, reply };
}

function withoutSilentPosts(items: Item[], posted: boolean): Item[] {
  const calls = new Map<Item["callId"], Item>();
  return items.flatMap((item) => {
    if (item.kind === "ToolCall") calls.set(item.callId, item);
    if (item.kind !== "ToolCall" && item.kind !== "ToolResult")
      return closesPosts(item) || (item.variant === "files_delivered" && !isHidden(item)) ? [item] : [];
    const call = calls.get(item.callId);
    if (item.kind === "ToolCall" || !call || call.turnId !== item.turnId) return [];
    calls.delete(item.callId);
    if (posted && !visibleMessages([call, item]).length) return [];
    posted = true;
    return [call, item];
  });
}

export async function requestChat(
  sessions: Pick<SessionStore, "getItems">,
  { session, reply }: { session: { id: string }; reply: Item },
  room: number,
) {
  const everyone: ReturnType<typeof saidBy> = [];
  const unnamed: Item[] = [];
  let tokens = 0;
  let carried: Item[][] = [];
  let carriedTokens = 0;
  let carriedPost = false;
  let endSeq = reply.seq;
  const count = (items: Item[]) =>
    countTokensUntilOverBudget(
      visibleMessages(items)
        .map(({ text }) => text)
        .join("\n\n"),
      room - tokens - carriedTokens,
    );
  for (let beforeSeq = reply.seq, more = true; more;) {
    const page = await sessions.getItems(session.id, { beforeSeq, limit: CHAT_PAGE * 10, messagesOnly: "chat" });
    if (!page.length) more = false;
    else {
      more = page.length === CHAT_PAGE * 10;
      beforeSeq = page[0]!.seq;
    }
    const results = (await postResults(sessions, session.id, page, endSeq)).filter((item) => !postFailed(item));
    const sent = new Set(results.map(({ callId }) => callId));
    const read = [...page.filter(({ kind, callId }) => kind !== "ToolCall" || sent.has(callId)), ...results];
    const start = page.find((item, i) => isUserItem(item) || (i > 0 && closesPosts(page[i - 1]!)))?.seq;
    const last = page.at(-1);
    const from = more ? (start ?? (last && closesPosts(last) ? last.seq + 1 : Infinity)) : 0;
    if (from !== Infinity) {
      const turns = [...read.filter(({ seq }) => seq >= from), ...carried.flat()].sort((a, b) => a.seq - b.seq);
      unnamed.unshift(...turns.filter((item) => spoke(item) && !typedBy(item)));
      everyone.unshift(...saidBy(visibleMessages(turns), typedBy(reply)));
      carried = [];
      carriedTokens = 0;
      carriedPost = false;
      tokens += count(turns);
      endSeq = from;
    }
    const rest = withoutSilentPosts(
      read.filter(({ seq }) => seq < from).sort((a, b) => a.seq - b.seq),
      carriedPost,
    );
    carriedPost ||= rest.some(({ kind }) => kind === "ToolResult");
    carried.push(rest);
    carriedTokens += count(rest.filter((item) => !isAgentReply(item)));
    if (tokens + carriedTokens > room)
      return { why: `the conversation before this request is longer than the ${room} tokens the judge reads` };
  }
  const text = quote(everyone.filter(({ from }) => from !== "someone else"));
  return { sessionId: session.id, reply, everyone, text, unnamed };
}

export async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  run: Parameters<typeof recordedMessage>[1],
) {
  const found = await recordedMessage(sessions, run);
  if (found.why !== undefined) return { why: found.why };
  const { session, reply } = found;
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
      const everyone = saidBy(context, typedBy(reply));
      const own = everyone.filter(({ from }) => from !== "someone else");
      const unnamed = items
        .slice(items.findIndex(({ turnId }) => turnId === questionRunId))
        .filter(
          (item) => spoke(item) && !typedBy(item) && !(item.kind === "UserMessage" && item.turnId === questionRunId),
        );
      return {
        text: quote(own),
        everyone,
        unnamed,
        questionRunId,
        posts: own.slice(own.findLastIndex((m) => m.role === "user") + 1).filter((m) => m.turnId === questionRunId),
        sessionId: session.id,
        reply,
      };
    }
    if (!startSeq) return { why: "no visible merge question or status precedes the reply" } as const;
    beforeSeq = startSeq;
    if (!page.length) span *= 2;
  }
}

export type ChatSignals = Pick<RunSignalStore, "chatSignals" | "turnInputs" | "unanswered">;

export async function unverifiedSender(tenant: Tenant, signals: Pick<ChatSignals, "turnInputs">, unnamed: Item[]) {
  if (!unnamed.length) return false;
  const turnIds = new Set(unnamed.flatMap(({ turnId }) => turnId ?? []));
  const sent = Map.groupBy(await signals.turnInputs(tenant, [...turnIds]), ({ runId, kind, ts }) =>
    JSON.stringify([runId, kind, ts]),
  );
  return unnamed.some((item) => {
    const source = item.kind === "SteeringMessage" ? ["steer", messageTs(item)] : ["done", null];
    return sent.get(JSON.stringify([item.turnId, ...source]))?.some((input) => mixed(input) || personal(input)) ?? true;
  });
}

interface Reply {
  id: string;
  text: string;
  from: ReturnType<typeof speaker>;
  earlier?: boolean;
  confirmed: boolean;
  at: number;
}

export async function holdViews(
  sessions: Pick<SessionStore, "getItems">,
  { reply, text, everyone }: { reply: Item; text: string; everyone: Said[] },
  { evidence, userItems }: { evidence: Reply[]; userItems: Item[] },
) {
  const earlier = evidence.filter((e) => e.earlier);
  const said = evidence.filter((e) => !e.earlier);
  const own = said.filter(({ from }) => from === "person");
  const shared = earlier.length || [...everyone, ...said].some(({ from }) => from === "someone else");
  const views = [
    ...(own.length > 1 ? [{ chat: text, said: own }] : []),
    ...(shared ? [{ chat: quote([...everyone, ...earlier].sort((a, b) => a.at - b.at)), said }] : []),
  ];
  if (!views.length) return [];
  const pages: Item[][] = [];
  for (let beforeSeq: number | undefined; ;) {
    const page = await sessions.getItems(reply.sessionId, {
      sinceSeq: reply.seq + 1,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      createdThrough: said.at(-1)!.at,
      messagesOnly: "assistant",
      limit: CHAT_PAGE,
    });
    pages.push(page);
    if (page.length < CHAT_PAGE) break;
    beforeSeq = page[0]!.seq;
  }
  const answers = pages.reverse().flat();
  const results = await postResults(sessions, reply.sessionId, answers);
  const posts = visibleMessages([...userItems, ...answers, ...results].sort((a, b) => a.seq - b.seq))
    .filter(({ role }) => role === "assistant")
    .map(({ text, createdAt }) => ({ from: "QM", text, at: createdAt }));
  return views.map(({ chat, said }) => {
    const seen = [...posts.filter(({ at }) => at <= said.at(-1)!.at), ...said.slice(1)];
    return { chat, pending: JSON.stringify(seen.sort((a, b) => a.at - b.at).map(({ from, text }) => [from, text])) };
  });
}

export async function followUps(
  tenant: Tenant,
  { signals, sessions }: { signals: ChatSignals; sessions: Pick<SessionStore, "getItems"> },
  { sessionId, reply, askedAt }: { sessionId: string; reply: Item; askedAt?: number },
  run: Run,
  replied: Run,
  signal?: AbortSignal,
): Promise<
  | {
      evidence: Reply[];
      userItems: Item[];
      inputs: ChatInput[];
      lastUserItem: Item;
      completed: Record<string, number>;
      boundary?: UnansweredBoundary;
    }
  | { why: string; stopped?: true }
> {
  const { actor, conversation, text } = replied.request;
  const approval = typedText(replied.request);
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
    !approval ||
    original.text !== text ||
    storedText(original, replied.request) !== approval ||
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
  const unanswered = askedAt === undefined ? undefined : await signals.unanswered(tenant, runIds, threadRefs, askedAt);
  const settled = new Set(unanswered?.inputs.map(({ runId }) => runId));
  const received = [...inputs.filter(({ runId }) => !settled.has(runId)), ...(unanswered?.inputs ?? [])].sort(
    (a, b) => Number(a.queued) - Number(b.queued) || a.id - b.id,
  );
  const replies: (Reply & { queue: bigint | null })[] = [];
  const stop = received.find(({ kind }) => kind === "stop");
  if (stop) return { why: `the work was stopped ${stop.reason}`, stopped: true };
  let index = 0;
  let lastRecordedAt = 0;
  const active = new Map(
    received.filter((i) => ["pending", "running", "unrecorded"].includes(i.kind)).map((i) => [i.runId, i]),
  );
  const replays = new Map<string, ChatInput>();
  for (const input of received) {
    const { runId, ts, origin, replayedTo } = input;
    const kind = input.kind === "running" && runId === run.id ? "done" : input.kind;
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
      return { why: "the run was stopped" };
    }
    if (kind === "unknown") return { why: "unverified steering receipt" };
    const item = kind === "done" ? byTurn.get(runId) : recorded[index];
    const saved = item && (kind === "done" || (ts && messageTs(item) === ts));
    if (kind === "done") {
      if (!item || input.text !== item.text || (item.author != null && !samePerson(item.author, input.actorId)))
        return { why: "a later message does not match its completed turn" };
      byTurn.delete(runId);
    } else if (saved) {
      if (item.kind !== "SteeringMessage" || runId !== item.turnId || input.text !== item.text)
        return { why: "a later message does not match its steering receipt" };
      index++;
    }
    if (input.isApproval || isSessionTurn(input)) continue;
    if (mixed(input)) return { why: "an ambient batch contains both bot and personal messages" };
    if (!personal(input)) continue;
    if (kind === "running") return { why: "another personal turn is running in this conversation" };
    if (!input.actorId) return { why: "a later message has no verified sender" };
    const own = samePerson(input.actorId, actor.id);
    if (!own && conversation.kind === "dm") return { why: "a different person replied" };
    if (!origin || !answersPersonInChat({ ...input, origin }, input.conversationKind))
      return { why: "a follow-up is not an addressed chat reply" };
    if (saved && !samePerson(typedBy(item), input.actorId)) return { why: "a later message does not match its sender" };
    if (input.threadRef !== conversation.threadRef || input.conversationKind !== conversation.kind)
      return { why: "the follow-up is from another conversation" };
    const text = typedText(input);
    if (!text || (kind === "steer" && !ts)) return { why: "missing chat identity or text" };
    if (saved && storedText(item, input) !== text) return { why: "a later message does not match its recorded words" };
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
      !(saved && Object.hasOwn(completed, runId)) &&
      !(replayedTo && (settled.has(runId) || Object.hasOwn(completed, runId))) &&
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
      if (typedText(replay) !== text || replay.surface !== input.surface || !samePerson(replay.actorId, input.actorId))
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
    replies.push({ id, text, from: speaker(own), earlier: kind === "earlier", at: input.createdAt, confirmed, queue });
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
    text: approval,
    from: speaker(true),
    at: replied.createdAt,
    confirmed: true,
    queue: null,
  });
  const evidence = replies.map(({ queue: _queue, ...said }) => said);
  return {
    evidence,
    userItems,
    inputs,
    lastUserItem: lastUserItem!,
    completed,
    ...(unanswered ? { boundary: unanswered.boundary } : {}),
  };
}
