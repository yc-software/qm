import { getHeapStatistics } from "node:v8";
import { CONFIG_DEFAULTS } from "../config.ts";
import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import type { Item } from "../sessions/items.ts";
import type { ReportSummary } from "../sessions/session-store.ts";
import { deliveryOrder, type visibleMessages } from "../sessions/session-share.ts";
import { instructionTimeline, recentMessageBudget, tooLong } from "./merge-timeline.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { marked, type Token } from "marked";
import { pullLink } from "./merge-references.ts";
import { unboundReportNumber } from "./merge-choices.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

export function historyIndexBudget(workers: number = CONFIG_DEFAULTS.workers) {
  if (!Number.isSafeInteger(workers) || workers < 0)
    throw new MergeDecisionError("invalid history concurrency for the per-worker heap share (docs/merge-evidence.md)");
  const reserveForOtherCoreWork = Math.max(0, CONFIG_DEFAULTS.workers - workers);
  return Math.floor(getHeapStatistics().heap_size_limit / (workers + reserveForOtherCoreWork));
}
const node24RetainedBytesPerLinkedReport = { at10k: 734, at50k: 721 };
const projectedMessageBytes = Math.ceil(Math.max(...Object.values(node24RetainedBytesPerLinkedReport)) / 1024) * 1024;
const indexFull = {
  why: "the conversation index exceeds the history memory budget; a lower worker count must still reserve heap for other core work (docs/merge-evidence.md)",
} as const;
type Messages = ReturnType<typeof visibleMessages>;
type Report = { digest: string; bytes: number };
interface HistoryIndex {
  boundary: number;
  messages: Messages;
  links: Map<number, string[]>;
  archived: Map<number, Report>;
}
type Handback = { turnId: string; seq: number; text: string; createdAt: number };
type PastSteer = Handback & { author: string; ts: string };
export const steerKey = (turnId: string, ts: string) => JSON.stringify([turnId, ts]);
export type HistoryPage =
  | {
      earlier: { seq: number; text: string }[];
      handbacks: (Handback | PastSteer)[];
      interrupted: boolean;
      late: boolean;
      shown: Messages;
      truncated: boolean;
      reports: Map<number, ReportSummary>;
      missing: (ReportSummary & { seq: number })[];
    }
  | { prefix: HistoryIndex }
  | { why: string };

export async function projectEvidence(
  reply: Item,
  pages: AsyncIterable<HistoryPage>,
  budget = HISTORY_BUDGET_DEFAULT_TOKENS,
  historyHeapBytes = historyIndexBudget(),
  prior?: readonly Item[],
  nonPersonal: readonly Item[] = [],
) {
  const blocks: Messages[] = [];
  const handbacks = new Map<string, Handback>();
  const steers = new Map<string, PastSteer>();
  const restrictions: { seq: number; text: string }[] = [];
  const links = new Map<number, string[]>();
  const archived = new Map<number, Report>();
  const literal = new Set<string>();
  linkedPulls(reply.text ?? "", literal);
  let interrupted = false;
  let late = false;
  const window = recentMessageBudget(reply.text ?? "", budget);
  const instructions = new Map<string, { text: string; digest: string }>();
  let bytes = 0;
  const instruction = (text: string) => {
    const copy = instructions.get(text);
    if (copy) return copy.text;
    bytes += text.length * 2;
    if (bytes <= historyHeapBytes) {
      const digest = hashId([JSON.stringify(text)], 64);
      bytes += digest.length;
      instructions.set(text, { text, digest });
    }
    return text;
  };
  const retain = (message: Messages[number]) => {
    const { text, role, sourceSeq, turnId, attachmentIds } = message;
    const report = archived.get(sourceSeq);
    bytes += projectedMessageBytes + (turnId?.length ?? 0) * 2;
    for (const id of attachmentIds ?? []) bytes += id.length * 2 + 64;
    if (role === "user") return { ...message, text: instruction(text) };
    bytes += text.length * 2 + (report?.digest.length ?? 0);
    for (const link of links.get(sourceSeq)!) bytes += link.length * 2 + 64;
    return message;
  };
  let recent = true;
  let truncated = false;
  const firstReply = prior?.[0]?.seq ?? reply.seq;
  for await (const page of pages) {
    if ("why" in page) return page;
    if ("prefix" in page) {
      if (recent) return tooLong;
      for (const { role, sourceSeq } of page.prefix.messages) {
        if (role !== "assistant") continue;
        links.set(sourceSeq, page.prefix.links.get(sourceSeq)!);
        const report = page.prefix.archived.get(sourceSeq);
        if (report) archived.set(sourceSeq, report);
      }
      blocks.push(page.prefix.messages.map(retain));
      if (bytes > historyHeapBytes) return indexFull;
      continue;
    }
    late = page.late;
    truncated ||= page.truncated;
    interrupted ||= page.interrupted;
    const { earlier, shown } = page;
    for (const item of page.handbacks) {
      bytes += projectedMessageBytes + (item.turnId.length + item.text.length) * 2;
      if ("ts" in item) {
        const key = steerKey(item.turnId, item.ts);
        if (steers.has(key)) return { why: "ambiguous earlier steer" } as const;
        bytes += (key.length + item.ts.length + item.author.length) * 2;
        steers.set(key, item);
      } else {
        if (handbacks.has(item.turnId)) return { why: "ambiguous worker handback" } as const;
        handbacks.set(item.turnId, item);
      }
    }
    for (const { seq, text } of earlier) {
      bytes += projectedMessageBytes;
      restrictions.push({ seq, text: instruction(text) });
    }
    for (let i = shown.length - 1; i >= 0; i--) {
      const message = shown[i]!;
      const { role, text, sourceSeq } = message;
      if (recent && (role !== "user" || sourceSeq < firstReply)) {
        if (!window.fits(text)) return tooLong;
        if (window.overflow || (role === "user" && message.turnId)) recent = false;
      }
      if (role === "assistant") {
        const hit = page.reports.get(sourceSeq);
        if (hit && (recent || hit.digest !== text))
          throw new MergeDecisionError("the archived report does not match its delivery");
        const refs = hit?.links ?? (text ? linkedPulls(text) : []);
        links.set(sourceSeq, refs);
        if (!recent && text) {
          const report = hit ?? { digest: hashId([text], 64), bytes: Buffer.byteLength(text) };
          archived.set(sourceSeq, report);
          if (!hit && text.trim()) page.missing.push({ seq: sourceSeq, ...report, links: refs });
          page.reports.delete(sourceSeq);
          message.text = "";
        }
      }
    }
    if (shown.length) blocks.push(shown.map(retain));
    if (bytes > historyHeapBytes) return indexFull;
    if (late) break;
  }
  restrictions.sort((a, b) => a.seq - b.seq);
  const context = deliveryOrder(blocks.reverse().flat());
  const questionRunId = context.findLast((message) => message.role === "assistant")?.turnId ?? reply.turnId!;
  let opening = 0;
  const entries = context.map((m, index) => {
    if (m.role === "user" && m.turnId) opening = index;
    return { ...m, opening };
  });
  const updates = [...nonPersonal, ...handbacks.values(), ...steers.values()]
    .map(({ seq, text }) => ({ seq, text, position: seq < reply.seq ? "before reply" : "after reply" }))
    .sort((a, b) => a.seq - b.seq);
  const fingerprint = hashId(
    [
      JSON.stringify(updates),
      JSON.stringify(restrictions.map(({ seq, text }) => [seq, instructions.get(text)!.digest])),
      ...entries.map((m) =>
        JSON.stringify([
          m.sourceSeq,
          m.turnId,
          m.role,
          m.role === "user" ? instructions.get(m.text)!.digest : (archived.get(m.sourceSeq)?.digest ?? m.text),
        ]),
      ),
    ],
    64,
  );
  const timeline = instructionTimeline(entries, {
    prior: late ? [] : (prior ?? []),
    firstReply,
    updates,
    restrictions,
    budget,
  });
  if (timeline.why !== undefined) return timeline;
  const { dialogue, groups, original, render } = timeline;
  if (groups.length && !window.overflow) {
    for (const message of dialogue) {
      if (!original(message)) continue;
      if (!window.fits(message.text)) return tooLong;
      if (window.overflow) break;
    }
  }
  const focus = async (
    reload: (seqs: number[]) => Promise<Map<number, string>>,
    texts: Map<number, string>,
    sources: readonly { text: string; at: number }[],
    latest: number,
    reports?: ReadonlySet<number>,
    subjects?: ReadonlySet<number>,
    { comparison, beforeSeq = Infinity }: { comparison?: boolean; beforeSeq?: number | undefined } = {},
  ) => {
    const selected = (opening: number) => opening >= latest || !!subjects?.has(opening) || !!reports?.has(opening);
    const messages = dialogue.filter(
      (m) =>
        m.sourceSeq < beforeSeq &&
        (original(m) || selected(m.opening) || ((reports || comparison) && m.role === "user")),
    );
    const selectedReports = messages.filter((m) => archived.has(m.sourceSeq));
    if (selectedReports.reduce((n, m) => n + archived.get(m.sourceSeq)!.bytes, 0) > MAX_LLM_REQUEST_BYTES)
      throw new MergeDecisionError(tooLong.why);
    const missing = selectedReports.map((m) => m.sourceSeq).filter((seq) => !texts.has(seq));
    const loaded = await reload(missing);
    for (const seq of missing) {
      const text = loaded.get(seq);
      if (!text || hashId([text], 64) !== archived.get(seq)!.digest)
        throw new MergeDecisionError("the selected report changed or disappeared");
      texts.set(seq, text);
    }
    return render(messages, texts, sources, selected, !!reports);
  };
  return {
    why: undefined,
    prefix:
      opening > 0 && !interrupted && !late
        ? {
            boundary: context[opening]!.sourceSeq,
            messages: context.slice(0, opening),
            links,
            archived,
          }
        : undefined,
    links,
    handbacks,
    steers,
    fingerprint,
    literal,
    overflow: window.overflow,
    replyOpening: context.length,
    continuous: !late && timeline.continuous,
    interrupted,
    late,
    groups,
    focus,
    questionRunId,
    latestOpening: opening,
    truncated,
    posts: dialogue.filter((m) => m.role === "assistant"),
  };
}

function linkedIdentity(token: Token) {
  if (token.type === "link" && token.text.trim()) return pullLink(token.href);
  return;
}

function linkedPulls(text: string, literal?: Set<string>) {
  const links: string[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    const link = linkedIdentity(token);
    if (!link || token.type !== "link") return;
    links.push(link.ref);
    if (token.text === link.url.href) literal?.add(link.ref);
  });
  return links;
}

export function reportSlots(text: string, label?: (index: number | undefined, text: string) => void) {
  const slots: (string | undefined)[] = [];
  let unresolvedAt: number | undefined;
  const inspect = (tokens: Token[], listItem = false) => {
    let uncertain = false;
    const start = slots.length;
    const caption: string[] = [];
    marked.walkTokens(tokens, (token) => {
      const ref = linkedIdentity(token)?.ref;
      if (ref && token.type === "link") {
        uncertain ||= token.text !== token.href && unboundReportNumber(token.text, ref);
        if (token.text !== token.href) label?.(slots.length, token.text);
        slots.push(ref);
        token.tokens = [];
      } else if (token.type === "list" || token.type === "table") uncertain = true;
      else if (!("tokens" in token && token.tokens?.length)) {
        if (label && (token.type === "text" || token.type === "codespan")) caption.push(token.text);
        if (unboundReportNumber(token.raw)) {
          if (listItem) uncertain = true;
          else unresolvedAt ??= slots.length;
        }
      }
    });
    if (caption.length && (listItem || slots.length > start))
      label?.(slots.length > start + 1 ? undefined : start, caption.join(" "));
    return uncertain;
  };
  for (const block of marked.lexer(text)) {
    if (block.type !== "list") {
      if (inspect([block])) return;
      continue;
    }
    for (const item of block.items) {
      const start = slots.length;
      const uncertain = inspect(item.tokens, true);
      if (slots.length === start) slots.push(undefined);
      else if (uncertain || slots.length !== start + 1) return;
    }
  }
  if (unresolvedAt !== undefined) {
    if (!unresolvedAt || unresolvedAt !== slots.length) return;
    slots.push(undefined);
  }
  return slots;
}
