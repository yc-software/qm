import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { assistantText, backwardMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { withAbort } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

import { projectEvidence, type HistoryPage } from "./merge-evidence.ts";

const CHAT_PAGE = 50;
const expired = { why: "the submission deadline elapsed or the request was cancelled while checking history" } as const;
type History = { sessionId: string; reply: Item };
type HistoryWindow = { deadline: number; signal?: AbortSignal | undefined };
const stopped = ({ deadline, signal }: HistoryWindow) => signal?.aborted || Date.now() >= deadline;

async function readHistory<T>(window: HistoryWindow, read: () => Promise<T>) {
  if (stopped(window)) return;
  try {
    const result = await withAbort(read, window.signal);
    if (!stopped(window)) return result;
  } catch (error) {
    if (!window.signal?.aborted) throw error;
  }
}

const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

export function hasChatAttachments(item: Item) {
  const files = item.body.attachments;
  return files != null && (!Array.isArray(files) || files.length > 0);
}

export function historyWindow(deadline: number, disconnect?: AbortSignal) {
  const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  return { deadline, signal: disconnect ? AbortSignal.any([disconnect, timeout]) : timeout };
}

export async function recordedReply(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
  window: HistoryWindow,
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await readHistory(window, () => sessions.getByThread(sessionId));
  if (!session) return stopped(window) ? expired : ({ why: "the original conversation is unavailable" } as const);
  const items = await readHistory(window, () =>
    sessions.getItems(session.id, {
      turnId: id,
      seqs: [turnUserSeq],
      messagesOnly: true,
      sinceClear: true,
      signal: window.signal,
    }),
  );
  if (!items) return expired;
  const [reply] = items;
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  return { sessionId: session.id, reply, why: undefined };
}

type Projection = Extract<Awaited<ReturnType<typeof projectEvidence>>, { posts: unknown }>;
const projections = new WeakMap<Pick<SessionStore, "getItems">, { key: string; value: WeakRef<Projection> }>();

export async function chatBefore(
  sessions: Pick<SessionStore, "getItems"> & Partial<Pick<SessionStore, "latestItemSeq">>,
  { sessionId, reply }: History,
  { budget, deadline = Infinity, signal, tenant }: { budget?: number; tenant?: Tenant } & Partial<HistoryWindow> = {},
) {
  const window = { deadline, signal };
  async function* pages(): AsyncGenerator<HistoryPage, void, void> {
    const speaker = typedBy(reply);
    const otherSpeaker = (item: Item) => speaker && spoke(item) && !samePerson(typedBy(item), speaker);
    let pastSpeaker = false;
    const project = backwardMessages(reply.seq);
    for (let beforeSeq = reply.seq; ;) {
      const page = await readHistory(window, () =>
        sessions.getItems(sessionId, {
          beforeSeq,
          signal,
          sinceClear: beforeSeq === reply.seq || pastSpeaker,
          messagesOnly: pastSpeaker ? "instructions" : "chat",
          limit: CHAT_PAGE,
        }),
      );
      if (!page) return yield expired;
      const first = page[0]?.seq;
      if (first !== undefined && first >= beforeSeq)
        return yield { why: "the conversation history is incomplete" } as const;
      if (page.some((item) => spoke(item) && item.author != null && !samePerson(item.author, typedBy(item))))
        return yield { why: "cannot verify who gave an earlier instruction" } as const;
      if (page.some((item) => spoke(item) && !otherSpeaker(item) && hasChatAttachments(item)))
        return yield { why: "cannot verify restrictions in an earlier attachment from this person" } as const;
      const boundary: number = pastSpeaker ? page.length : page.findLastIndex(otherSpeaker);
      pastSpeaker ||= boundary >= 0;
      const earlier = pastSpeaker ? page.slice(0, boundary).filter((item) => spoke(item) && !otherSpeaker(item)) : [];
      const done = page.length < CHAT_PAGE;
      const shown = project(page.slice(boundary + 1), done || pastSpeaker);
      yield { earlier, shown };
      if (done || first === undefined) break;
      beforeSeq = first;
    }
  }
  const reload = async (seqs: number[]) => {
    if (stopped(window)) throw new MergeDecisionError(expired.why);
    const texts = new Map<number, string>();
    for (let i = 0; i < seqs.length; i += CHAT_PAGE) {
      const batch = seqs.slice(i, i + CHAT_PAGE);
      const items = await readHistory(window, () =>
        sessions.getItems(sessionId, {
          seqs: batch,
          sinceClear: i + batch.length === seqs.length,
          signal: window.signal,
        }),
      );
      if (!items) throw new MergeDecisionError(expired.why);
      for (const item of items) texts.set(item.seq, assistantText(item));
    }
    return texts;
  };
  const latest =
    tenant && sessions.latestItemSeq ? await readHistory(window, () => sessions.latestItemSeq!(sessionId)) : undefined;
  if (stopped(window)) return expired;
  const key =
    tenant &&
    latest !== undefined &&
    latest >= reply.seq &&
    hashId([JSON.stringify([tenant.id, sessionId, reply, budget, latest])], 64);
  const cached = key ? projections.get(sessions) : undefined;
  const previous = cached && cached.key === key ? cached.value.deref() : undefined;
  const projection = previous ?? (await projectEvidence(reply, pages(), budget));
  if (projection.why !== undefined) return projection;
  if (key && !previous) projections.set(sessions, { key, value: new WeakRef(projection) });
  return { ...projection, focus: projection.focus.bind(null, reload) };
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
  { sessionId, reply }: History,
  run: Run,
  replied: Run,
  window: HistoryWindow,
): Promise<
  | { evidence: Reply[]; inputs: ChatInput[]; lastUserItem: Item; completed: Record<string, number> }
  | { why: string; stopped?: true }
> {
  const { actor, conversation, text } = replied.request;
  const receipt = (item: Item) => ({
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
  const byTurn = new Map<string, ReturnType<typeof receipt>>();
  let lastUserItem: Item | undefined, original: Item | undefined;
  for (let beforeSeq: number | undefined; ;) {
    const page = await readHistory(window, () =>
      sessions.getItems(sessionId, {
        sinceSeq: reply.seq,
        signal: window.signal,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        messagesOnly: "user",
        limit: CHAT_PAGE,
      }),
    );
    if (!page) return expired;
    const first = page[0]?.seq;
    if (first === undefined || (beforeSeq !== undefined && first >= beforeSeq))
      return { why: "Incomplete follow-up evidence" };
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
