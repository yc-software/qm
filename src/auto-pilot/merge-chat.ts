import { isDeepStrictEqual } from "node:util";
import { samePerson } from "../directory/person.ts";
import type { Run } from "../runs/run-store.ts";
import { messageRevision } from "../sessions/message-revisions.ts";
import { isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { assistantText, backwardMessages, visibleMessages } from "../sessions/session-share.ts";
import type { ReportSummary, SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { withAbort } from "../util/async.ts";
import { CONFIG_DEFAULTS } from "../config.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

import { historyIndexBudget, projectEvidence, type HistoryPage } from "./merge-evidence.ts";

export const CHAT_PAGE = 50;
const HISTORY_PAGE_BYTES = 4 * 1024 * 1024;
const HISTORY_PAGE_ROWS = HISTORY_PAGE_BYTES / 512;
export const interruptedReply =
  "another message was delivered between replies; cannot verify whether the proposal changed";

type Delivered = ReturnType<typeof visibleMessages>[number];
function attachmentMetadata(message: Delivered) {
  return (
    message.fileDelivery === true && message.turnId === undefined && !message.text && !!message.attachmentIds?.length
  );
}

export function interveningDelivery(messages: Delivered[], seq: number, at: number) {
  return messages.some(
    (m) => m.role === "assistant" && !attachmentMetadata(m) && (m.deliveredSeq > seq || !(m.deliveredAt <= at)),
  );
}
export const expired = {
  why: "the submission deadline elapsed or the request was cancelled while checking history",
} as const;
export type History = { sessionId: string; reply: Item };
export type HistoryWindow = { deadline: number; signal?: AbortSignal | undefined };
const stopped = ({ deadline, signal }: HistoryWindow) => signal?.aborted || Date.now() >= deadline;

export async function readHistory<T>(window: HistoryWindow, read: () => Promise<T>) {
  if (stopped(window)) return;
  try {
    const result = await withAbort(read, window.signal);
    if (!stopped(window)) return result;
  } catch (error) {
    if (!window.signal?.aborted) throw error;
  }
}

export const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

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
  {
    sessionId,
    reply,
    prior,
    sources = [],
    at,
    originalAt = at,
    nonPersonal = [],
  }: History & {
    prior?: readonly Item[];
    sources?: readonly { text: string; at: number }[];
    at?: number;
    originalAt?: number;
    nonPersonal?: readonly Item[];
  },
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
  let reusable = !!speaker && !prior?.length && !nonPersonal.length;
  for (const item of nonPersonal) {
    if (!spoke(item) || !item.author || (item.body.speakerId != null && !samePerson(typedBy(item), item.author)))
      return { why: "cannot verify who gave an earlier instruction" } as const;
    if (hasChatAttachments(item)) return { why: "cannot verify restrictions in a steering attachment" } as const;
  }
  async function* pages(): AsyncGenerator<HistoryPage, void, void> {
    const expected = new Map(prior?.map((item) => [item.seq, item]));
    const updates = new Map(nonPersonal.filter((item) => item.seq < reply.seq).map((item) => [item.seq, item]));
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
            compact: !expected.size && !updates.size,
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
      const cut =
        reusable && prefix
          ? page.findIndex((item) => item.seq === prefix.boundary && item.kind === "UserMessage" && spoke(item))
          : -1;
      if (cut >= 0) page.splice(0, cut);
      const first = page[0]?.seq;
      if (updates.size)
        for (const [i, item] of page.entries()) {
          if (!updates.has(item.seq)) continue;
          if (!isDeepStrictEqual(updates.get(item.seq), item)) return yield { why: "the steering history changed" };
          updates.delete(item.seq);
          page[i] = { ...item, hidden: true };
        }
      if (first !== undefined && first >= beforeSeq)
        return yield { why: "the conversation history is incomplete" } as const;
      const handbacks = [];
      for (const [i, item] of page.entries()) {
        if (!spoke(item) || item.author == null || samePerson(item.author, typedBy(item))) continue;
        if (
          item.body.speakerId !== undefined ||
          (item.kind === "UserMessage" && !samePerson(item.author, speaker)) ||
          !item.turnId ||
          !item.text ||
          hasChatAttachments(item) ||
          originalAt === undefined ||
          !(item.createdAt <= originalAt)
        )
          return yield { why: "cannot verify who gave an earlier instruction" } as const;
        const update = { turnId: item.turnId, seq: item.seq, text: item.text, createdAt: item.createdAt };
        if (item.kind === "SteeringMessage") {
          const ts = messageTs(item);
          if (!ts) return yield { why: "missing earlier steering timestamp" };
          handbacks.push({ ...update, ts, author: item.author });
        } else handbacks.push(update);
        page[i] = { ...item, hidden: true };
      }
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
      const part = page.slice(boundary + 1);
      if (prior?.length) {
        for (const [index, item] of part.entries()) {
          if (item.seq < prior[0]!.seq || !spoke(item)) continue;
          if (!isDeepStrictEqual(expected.get(item.seq), item)) return yield { why: "the steering history changed" };
          expected.delete(item.seq);
          part[index] = { ...item, body: { ...item.body, display: item.text } };
        }
      }
      const shown = project(part, done || pastSpeaker);
      const firstReply = prior?.[0]?.seq ?? reply.seq;
      const missing: (ReportSummary & { seq: number })[] = [];
      yield {
        handbacks,
        earlier,
        shown:
          at === undefined
            ? shown
            : shown.filter(
                (m) =>
                  m.role !== "assistant" ||
                  (m.deliveredAt <= at && (!attachmentMetadata(m) || m.deliveredSeq < firstReply)),
              ),
        truncated: pastSpeaker,
        reports,
        missing,
        interrupted: originalAt !== undefined && interveningDelivery(shown, firstReply, originalAt),
        late: at !== undefined && interveningDelivery(shown, reply.seq, at),
      };
      const save = sessions.indexReports;
      if (pastOpening && save && missing.length) {
        await readHistory(window, () => save(tenant, sessionId, missing, window.signal));
        if (stopped(window)) return yield expired;
      }
      pastOpening ||= shown.some((m) => m.role === "user" && m.turnId && m.sourceSeq < firstReply);
      if (cut >= 0 && prefix) yield { prefix };
      if (done || first === undefined) break;
      beforeSeq = first;
    }
    if (revisions.size) yield { why: "cannot verify who revised an earlier instruction" };
    if (updates.size || expected.size) yield { why: "the original instructions are missing from the steering history" };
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
  const key =
    latest !== undefined &&
    latest >= reply.seq &&
    hashId([JSON.stringify([scope, reply, prior, nonPersonal, at, originalAt, latest])], 64);
  const cached = key ? projections.get(sessions) : undefined;
  const indexed = cached?.value.deref();
  const previous = cached?.key === key ? indexed : undefined;
  const candidate = !previous && reusable && cached?.scope === scope && cached.reusable ? indexed?.prefix : undefined;
  const prefix =
    candidate && !interveningDelivery(candidate.messages, reply.seq, Math.min(at ?? Infinity, originalAt ?? Infinity))
      ? candidate
      : undefined;
  const projection = previous ?? (await projectEvidence(reply, pages(), budget, historyHeapBytes, prior, nonPersonal));
  if (projection.why !== undefined) return projection;
  const { prefix: _prefix, ...result } = projection;
  if (key && !previous) projections.set(sessions, { key, value: new WeakRef(projection), scope, reusable });
  const texts = new Map<number, string>();
  const otherSenders = nonPersonal.filter((item) => !samePerson(item.author, speaker));
  const crossedSender = otherSenders.some((item) => item.seq < reply.seq);
  return {
    ...result,
    continuous: projection.continuous && !otherSenders.length,
    interrupted: projection.interrupted || crossedSender,
    crossedSender,
    focus: projection.focus.bind(null, reload, texts, sources),
    focusedText: (post: Projection["posts"][number]) => texts.get(post.sourceSeq) ?? post.text,
  };
}
