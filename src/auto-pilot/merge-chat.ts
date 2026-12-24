import { isDeepStrictEqual } from "node:util";
import { answersPersonInChat, isSessionTurn, runStarter } from "../core/turn-origin.ts";
import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import { samePerson } from "../directory/person.ts";
import type { ChatInput, RunSignalStore } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { isAgentReply, isHidden, isOverheard, isUserItem, messageTs, typedBy, type Item } from "../sessions/items.ts";
import { assistantText, projectMessages, visibleMessages } from "../sessions/session-share.ts";
import { PARENT_INTERRUPT, USER_STOP, USER_STOP_ALL } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { withAbort } from "../util/async.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { marked } from "marked";
import { isPullKey } from "./pull-watch.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

const CHAT_PAGE = 50;
const tooLong = { why: "the selected evidence exceeds the policy model's history budget" } as const;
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
    sessions.getItems(session.id, { turnId: id, seqs: [turnUserSeq], messagesOnly: true, signal: window.signal }),
  );
  if (!items) return expired;
  const [reply] = items;
  if (!reply || !spoke(reply)) return { why: "the original reply is not a visible personal message" } as const;
  return { sessionId: session.id, reply, why: undefined };
}

export async function chatBefore(
  sessions: Pick<SessionStore, "getItems">,
  { sessionId, reply }: History,
  {
    budget = HISTORY_BUDGET_DEFAULT_TOKENS,
    deadline = Infinity,
    signal,
  }: { budget?: number } & Partial<HistoryWindow> = {},
) {
  const speaker = typedBy(reply);
  const otherSpeaker = (item: Item) => speaker && spoke(item) && !samePerson(typedBy(item), speaker);
  const blocks: ReturnType<typeof visibleMessages>[] = [];
  const restrictions: string[] = [];
  let pastSpeaker = false;
  const links = new Map<number, Set<string>>();
  const archived = new Map<number, { digest: string; bytes: number }>();
  let recent = true;
  let priorBytes = MAX_LLM_REQUEST_BYTES;
  let remaining = budget;
  const receipts = new Map<string, Item>();
  let pending: Item | undefined;
  const window = { deadline, signal };
  for (let beforeSeq = reply.seq; ;) {
    const page = await readHistory(window, () =>
      sessions.getItems(sessionId, {
        beforeSeq,
        signal,
        sinceClear: beforeSeq === reply.seq,
        messagesOnly: "chat",
        limit: CHAT_PAGE,
      }),
    );
    if (!page) return expired;
    const first = page[0]?.seq;
    if (first !== undefined && first >= beforeSeq) return { why: "the conversation history is incomplete" } as const;
    if (page.some((item) => spoke(item) && item.author != null && !samePerson(item.author, typedBy(item))))
      return { why: "cannot verify who gave an earlier instruction" } as const;
    if (page.some((item) => spoke(item) && !otherSpeaker(item) && hasChatAttachments(item)))
      return { why: "cannot verify restrictions in an earlier attachment from this person" } as const;
    const boundary = pastSpeaker ? page.length : page.findLastIndex(otherSpeaker);
    if (boundary >= 0) {
      pastSpeaker = true;
      const earlier = page.slice(0, boundary).filter((item) => spoke(item) && !otherSpeaker(item));
      for (const { text } of visibleMessages(earlier).reverse()) {
        priorBytes -= Buffer.byteLength(JSON.stringify(text));
        if (priorBytes < 0) return tooLong;
        restrictions.push(text);
      }
    }
    const done = page.length < CHAT_PAGE;
    const part: Item[] = [];
    for (let i = page.length - 1; i > boundary; i--) {
      const item = page[i]!;
      if (item.kind === "ToolResult") {
        if (receipts.has(item.callId)) return { why: "the status has conflicting delivery receipts" } as const;
        receipts.set(item.callId, item);
        continue;
      }
      if (isUserItem(item) || isAgentReply(item)) receipts.clear();
      if (item.kind === "ToolCall") {
        const receipt = receipts.get(item.callId);
        if (receipt) part.push(receipt);
        receipts.delete(item.callId);
      }
      part.push(item);
    }
    if (pending) part.push(pending);
    part.sort((a, b) => a.seq - b.seq);
    const reset = part.findIndex((item) => isUserItem(item) || isAgentReply(item));
    const head = part[reset];
    pending =
      !pastSpeaker && !done && head && isAgentReply(head) && !projectMessages(part.slice(0, reset)).posted
        ? head
        : undefined;
    const shown = visibleMessages(pending ? part.slice(reset + 1) : part);
    for (let i = shown.length - 1; i >= 0; i--) {
      const message = shown[i]!;
      const { role, text, sourceSeq } = message;
      if (role === "assistant") links.set(sourceSeq, linkedPulls(text));
      if (!recent && role === "assistant" && text) {
        archived.set(sourceSeq, { digest: hashId([text], 64), bytes: Buffer.byteLength(text) });
        message.text = "";
      }
      if (role === "user") {
        priorBytes -= Buffer.byteLength(text);
        if (priorBytes < 0) return tooLong;
      }
      if (!recent) continue;
      remaining -= countTokensUntilOverBudget(text, remaining);
      if (remaining < 0) return tooLong;
      if (role === "user" && message.turnId) recent = false;
    }
    if (shown.length) blocks.push(shown);
    if (done || first === undefined) break;
    beforeSeq = first;
  }
  return projectEvidence(
    sessions,
    sessionId,
    reply,
    blocks
      .reverse()
      .flat()
      .sort((a, b) => a.deliveredSeq - b.deliveredSeq),
    links,
    archived,
    budget,
    window,
    restrictions.reverse(),
  );
}

function projectEvidence(
  sessions: Pick<SessionStore, "getItems">,
  sessionId: string,
  reply: Item,
  context: ReturnType<typeof visibleMessages>,
  links: Map<number, Set<string>>,
  archived: Map<number, { digest: string; bytes: number }>,
  budget: number,
  window: HistoryWindow,
  restrictions: string[],
) {
  const questionRunId = context.findLast((message) => message.role === "assistant")?.turnId ?? reply.turnId!;
  let opening = 0;
  const dialogue = context.map((m, index) => {
    if (m.role === "user" && m.turnId) opening = index;
    return { ...m, opening };
  });
  const fingerprint = hashId(
    [
      JSON.stringify(restrictions),
      ...dialogue.map((m) =>
        JSON.stringify([m.sourceSeq, m.turnId, m.role, archived.get(m.sourceSeq)?.digest ?? m.text]),
      ),
    ],
    64,
  );
  const focus = async (latest: number, reports?: ReadonlySet<number>, subjects?: ReadonlySet<number>) => {
    if (stopped(window)) throw new MergeDecisionError(expired.why);
    const selected = (opening: number) => opening >= latest || subjects?.has(opening) || reports?.has(opening);
    const messages = dialogue.filter((m) => selected(m.opening) || (reports && m.role === "user"));
    const missing = messages.filter((m) => archived.has(m.sourceSeq) && !m.text);
    if (missing.length) {
      if (missing.reduce((n, m) => n + archived.get(m.sourceSeq)!.bytes, 0) > MAX_LLM_REQUEST_BYTES)
        throw new MergeDecisionError(tooLong.why);
      for (let i = 0; i < missing.length; i += CHAT_PAGE) {
        const batch = missing.slice(i, i + CHAT_PAGE);
        const items = await readHistory(window, () =>
          sessions.getItems(sessionId, {
            seqs: batch.map((m) => m.sourceSeq),
            sinceClear: true,
            signal: window.signal,
          }),
        );
        if (!items) throw new MergeDecisionError(expired.why);
        const texts = new Map(items.map((m) => [m.seq, assistantText(m)]));
        for (const message of batch) {
          const text = texts.get(message.sourceSeq);
          if (!text || hashId([text], 64) !== archived.get(message.sourceSeq)!.digest)
            throw new MergeDecisionError("the selected report changed or disappeared");
          message.text = text;
        }
      }
    }
    const lines: string[] = [];
    const prior = reports ? [...restrictions] : [];
    const flush = () => {
      if (prior.length)
        lines.push(`Earlier instructions from this person (intervening reports omitted): ${JSON.stringify(prior)}`);
      prior.length = 0;
    };
    for (const m of messages) {
      if (!selected(m.opening)) prior.push(m.text);
      else {
        flush();
        lines.push(`${m.role === "assistant" ? "QM" : "Person"}: ${m.text}`);
      }
    }
    flush();
    const text = lines.join("\n\n");
    if (countTokensUntilOverBudget(text, budget) > budget) throw new MergeDecisionError(tooLong.why);
    return text;
  };
  return {
    why: undefined,
    links,
    named: linkedPulls(reply.text ?? ""),
    fingerprint,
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

function linkedPulls(text: string) {
  const links = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
    if (resource !== "pull" || !number || extra !== undefined) return;
    const ref = `${owner}/${repo}#${number}`;
    if (isPullKey(`github.com/${ref}`)) links.add(ref);
  });
  return links;
}
