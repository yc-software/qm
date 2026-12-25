import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { assistantText, backwardMessages, visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import { messageRevision } from "../sessions/message-revisions.ts";
import type { ReportSummary, SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { withAbort } from "../util/async.ts";
import { CONFIG_DEFAULTS } from "../config.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

import { historyIndexBudget, projectEvidence, type HistoryPage } from "./merge-evidence.ts";

const CHAT_PAGE = 50;
const HISTORY_PAGE_BYTES = 4 * 1024 * 1024;
const HISTORY_PAGE_ROWS = HISTORY_PAGE_BYTES / 512;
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
  tenant: Tenant,
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  { sessionId, id, turnUserSeq }: Pick<Run, "sessionId" | "id" | "turnUserSeq">,
  window: HistoryWindow,
) {
  if (turnUserSeq == null) return { why: "the reply has no recorded turn boundary" } as const;
  const session = await readHistory(window, () => sessions.getByThread(sessionId, tenant));
  if (!session) return stopped(window) ? expired : ({ why: "the original conversation is unavailable" } as const);
  const items = await readHistory(window, () =>
    sessions.getItems(session.id, {
      evidenceTenant: tenant,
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
const projections = new WeakMap<
  Pick<SessionStore, "getItems">,
  {
    key: string;
    value: WeakRef<Projection>;
    scope: string;
    reusable: boolean;
  }
>();

export async function chatBefore(
  tenant: Tenant,
  sessions: Pick<SessionStore, "getItems"> & Partial<Pick<SessionStore, "latestItemSeq" | "indexReports">>,
  { sessionId, reply }: History,
  {
    budget,
    workers,
    deadline = Date.now() + CONFIG_DEFAULTS.leaseTtlMs,
    signal,
  }: { budget?: number; workers?: number | undefined } & Partial<HistoryWindow> = {},
) {
  const window = signal ? { deadline, signal } : historyWindow(deadline);
  const speaker = typedBy(reply);
  const historyHeapBytes = historyIndexBudget(workers);
  const scope = JSON.stringify([tenant.id, sessionId, speaker, budget, historyHeapBytes]);
  let reusable = !!speaker;
  async function* pages(): AsyncGenerator<HistoryPage, void, void> {
    const otherSpeaker = (item: Item) => speaker && spoke(item) && !samePerson(typedBy(item), speaker);
    let pastSpeaker = false;
    let pastOpening = false;
    const reports = new Map<number, ReportSummary>();
    const project = backwardMessages(reply.seq);
    const revisions = new Map<string, { seq: number; text: string }[]>();
    let pendingBytes = 0;
    let limit = CHAT_PAGE;
    for (let beforeSeq = reply.seq; ;) {
      let overflow = false;
      let pageBytes = 0;
      const page = await readHistory(window, () =>
        sessions.getItems(sessionId, {
          evidenceTenant: tenant,
          beforeSeq,
          signal: window.signal,
          sinceClear: beforeSeq === reply.seq || pastSpeaker,
          messagesOnly: pastSpeaker ? "instructions" : "chat",
          limit,
          historyPage: {
            maxBytes: HISTORY_PAGE_BYTES,
            maxRowBytes: historyHeapBytes,
            compact: true,
            ...(pastOpening && { index: reports }),
            onPage: (bytes, more) => {
              pageBytes = bytes;
              overflow = more;
            },
          },
        }),
      );
      if (!page) return yield expired;
      reusable &&= !page.some(
        (item) =>
          item.kind === "Retraction" ||
          (spoke(item) && (typedBy(item) !== speaker || (item.author != null && item.author !== speaker))),
      );
      const prefix = reusable && cached?.scope === scope && cached.reusable ? indexed?.prefix : undefined;
      const cut = prefix
        ? page.findIndex((item) => item.seq === prefix.boundary && item.kind === "UserMessage" && spoke(item))
        : -1;
      if (cut >= 0) page.splice(0, cut);
      const first = page[0]?.seq;
      if (first !== undefined && first >= beforeSeq)
        return yield { why: "the conversation history is incomplete" } as const;
      if (page.some((item) => spoke(item) && item.author != null && !samePerson(item.author, typedBy(item))))
        return yield { why: "cannot verify who gave an earlier instruction" } as const;
      if (page.some((item) => spoke(item) && !otherSpeaker(item) && hasChatAttachments(item)))
        return yield { why: "cannot verify restrictions in an earlier attachment from this person" } as const;
      const boundary: number = pastSpeaker
        ? page.length
        : page.findLastIndex((item) => item.kind === "Retraction" || otherSpeaker(item));
      pastSpeaker ||= boundary >= 0;
      const earlier = [];
      for (let i = Math.min(boundary, page.length - 1); i >= 0; i--) {
        const item = page[i]!;
        if (item.kind === "Retraction") {
          const change = messageRevision(item);
          if (!change || isHidden(item)) return yield { why: "incomplete message revision" };
          if (change.sourceRole === "agent") continue;
          if (!change.ts || change.targetSeq !== undefined) return yield { why: "unverified instruction revision" };
          const edits = revisions.get(change.ts) ?? [];
          if (!revisions.has(change.ts)) pendingBytes += change.ts.length * 2 + 128;
          if (change.action === "edited") {
            if (typeof change.text !== "string" || !change.text.trim()) return yield { why: "missing edit text" };
            pendingBytes += change.text.length * 2 + 64;
            edits.push({ seq: item.seq, text: change.text });
          }
          revisions.set(change.ts, edits);
        } else if (spoke(item)) {
          const ts = messageTs(item);
          const edits = ts && revisions.get(ts);
          if (ts && edits) {
            revisions.delete(ts);
            pendingBytes -= ts.length * 2 + 128;
            for (const edit of edits) {
              pendingBytes -= edit.text.length * 2 + 64;
              if (!otherSpeaker(item)) earlier.push(edit);
            }
          }
          if (!otherSpeaker(item))
            for (const { text } of visibleMessages([item])) earlier.push({ seq: item.seq, text });
        }
      }
      const done = cut >= 0 || (!overflow && page.length < limit);
      if (pendingBytes > historyHeapBytes) return yield { why: "the pending edits exceed the history memory budget" };
      const estimatedRows = Math.ceil((HISTORY_PAGE_BYTES * page.length) / Math.max(1, pageBytes));
      limit = Math.min(HISTORY_PAGE_ROWS, Math.max(2, estimatedRows));
      const shown = project(page.slice(boundary + 1), done || pastSpeaker);
      const missing: (ReportSummary & { seq: number })[] = [];
      yield { earlier, shown, truncated: pastSpeaker, reports, missing };
      const save = sessions.indexReports;
      if (pastOpening && save && missing.length) {
        await readHistory(window, () => save(tenant, sessionId, missing, window.signal));
        if (stopped(window)) return yield expired;
      }
      pastOpening ||= shown.some((m) => m.role === "user" && m.turnId);
      if (cut >= 0 && prefix) yield { prefix };
      if (done || first === undefined) break;
      beforeSeq = first;
    }
    if (revisions.size) yield { why: "cannot verify who revised an earlier instruction" };
  }
  const reload = async (seqs: number[]) => {
    if (stopped(window)) throw new MergeDecisionError(expired.why);
    const texts = new Map<number, string>();
    for (let i = 0; i < seqs.length; i += CHAT_PAGE) {
      const remaining = new Set(seqs.slice(i, i + CHAT_PAGE));
      while (remaining.size) {
        let overflow = false;
        const items = await readHistory(window, () =>
          sessions.getItems(sessionId, {
            evidenceTenant: tenant,
            seqs: [...remaining],
            sinceClear: true,
            signal: window.signal,
            limit: remaining.size,
            messagesOnly: "chat",
            historyPage: {
              compact: true,
              maxBytes: HISTORY_PAGE_BYTES,
              maxRowBytes: historyHeapBytes,
              onPage: (_, more) => {
                overflow = more;
              },
            },
          }),
        );
        if (!items) throw new MergeDecisionError(expired.why);
        for (const item of items) {
          if (!remaining.delete(item.seq)) throw new MergeDecisionError("unexpected report in the selected history");
          texts.set(item.seq, assistantText(item));
        }
        if (!overflow || !items.length) break;
      }
    }
    return texts;
  };
  const latest = sessions.latestItemSeq
    ? await readHistory(window, () => sessions.latestItemSeq!(sessionId, tenant))
    : undefined;
  if (stopped(window)) return expired;
  const key = latest !== undefined && latest >= reply.seq && hashId([JSON.stringify([scope, reply, latest])], 64);
  const cached = key ? projections.get(sessions) : undefined;
  const indexed = cached?.value.deref();
  const previous = cached?.key === key ? indexed : undefined;
  const projection = previous ?? (await projectEvidence(reply, pages(), budget, historyHeapBytes));
  if (projection.why !== undefined) return projection;
  const { prefix: _prefix, ...result } = projection;
  if (key && !previous) projections.set(sessions, { key, value: new WeakRef(projection), scope, reusable });
  const texts = new Map<number, string>();
  return {
    ...result,
    focus: projection.focus.bind(null, reload, texts),
    focusedText: (post: Projection["posts"][number]) => texts.get(post.sourceSeq) ?? post.text,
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
