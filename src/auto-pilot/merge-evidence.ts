import { getHeapStatistics } from "node:v8";
import { CONFIG_DEFAULTS } from "../config.ts";
import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import type { Item } from "../sessions/items.ts";
import type { ReportSummary } from "../sessions/session-store.ts";
import { deliveryOrder, type visibleMessages } from "../sessions/session-share.ts";
import { countTokens, countTokensUntilOverBudget } from "../util/tokens.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { marked, type Token } from "marked";
import { pullLink } from "./merge-references.ts";
import { unboundReportNumber } from "./merge-choices.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

const tooLong = { why: "the selected evidence exceeds the policy model's history budget" } as const;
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
export type HistoryPage =
  | {
      earlier: { seq: number; text: string }[];
      shown: Messages;
      truncated: boolean;
      reports: Map<number, ReportSummary>;
      missing: (ReportSummary & { seq: number })[];
    }
  | { prefix: HistoryIndex }
  | { why: string };

type Earlier = { text: string; repeats: number; prefix: string; suffix: string | number };

function column(values: (string | number)[]) {
  const first = values[0];
  if (typeof first === "number" && values.every((value, i) => value === first + i)) {
    const range = { first, last: first + values.length - 1 };
    if (JSON.stringify(range).length < JSON.stringify({ suffixes: values }).length) return range;
  }
  return values;
}

function numberedWords(text: string) {
  return text.split(" ").map((word) => {
    const n = Number(word);
    return Number.isSafeInteger(n) && String(n) === word ? n : word;
  });
}

function compactEarlier(prior: Earlier[]) {
  const entries: (
    | string
    | { text: string; repeats: number }
    | { prefix: string; suffixes: (string | number)[] }
    | { prefix: string; first: number; last: number }
    | { words: (string | ReturnType<typeof column>)[] }
  )[] = [];
  let overhead: number | undefined;
  let end = 0;
  for (const [i, { text, repeats, prefix, suffix }] of prior.entries()) {
    if (i < end) continue;
    if (repeats > 1) {
      entries.push({ text, repeats });
      continue;
    }
    end = i + 1;
    while (prefix && prior[end]?.prefix === prefix && prior[end]?.repeats === 1) end++;
    const copies = end - i - 1;
    if (copies && (typeof suffix === "number" || copies > (overhead ??= countTokens('{"prefix":"","suffixes":[]}')))) {
      const values = column(prior.slice(i, end).map((item) => item.suffix));
      entries.push(Array.isArray(values) ? { prefix, suffixes: values } : { prefix, ...values });
      continue;
    }
    if (!copies && end < prior.length && typeof suffix === "string") {
      const first = numberedWords(text);
      const rows = [first];
      while (prior[end]?.repeats === 1) {
        const row = numberedWords(prior[end]!.text);
        if (
          row.length !== first.length ||
          first.some((word, j) => (typeof word === "number" ? typeof row[j] !== "number" : word !== row[j]))
        )
          break;
        rows.push(row);
        end++;
      }
      if (rows.length > 1) {
        const words = first.map((word, j) => (typeof word === "string" ? word : column(rows.map((row) => row[j]!))));
        if (JSON.stringify({ words }).length < rows.reduce((n, _, j) => n + prior[i + j]!.text.length, 0)) {
          entries.push({ words });
          continue;
        }
      }
    }
    for (const item of prior.slice(i, end)) entries.push(item.text);
  }
  return entries;
}

export async function projectEvidence(
  reply: Item,
  pages: AsyncIterable<HistoryPage>,
  budget = HISTORY_BUDGET_DEFAULT_TOKENS,
  historyHeapBytes = historyIndexBudget(),
) {
  const blocks: Messages[] = [];
  const restrictions: { seq: number; text: string }[] = [];
  const links = new Map<number, string[]>();
  const archived = new Map<number, Report>();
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
    for (const { ids } of message.pendingFiles ?? []) {
      bytes += projectedMessageBytes;
      for (const id of ids) bytes += id.length * 2 + 64;
    }
    if (role === "user") return { ...message, text: instruction(text) };
    bytes += text.length * 2 + (report?.digest.length ?? 0);
    for (const link of links.get(sourceSeq)!) bytes += link.length * 2 + 64;
    return message;
  };
  let recent = true;
  let truncated = false;
  let remaining = budget;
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
    const { earlier, shown } = page;
    truncated ||= page.truncated;
    for (const { seq, text } of earlier) {
      bytes += projectedMessageBytes;
      restrictions.push({ seq, text: instruction(text) });
    }
    for (let i = shown.length - 1; i >= 0; i--) {
      const message = shown[i]!;
      const { role, text, sourceSeq } = message;
      if (role === "assistant") {
        const hit = page.reports.get(sourceSeq);
        if (hit && (recent || hit.digest !== text))
          throw new MergeDecisionError("the archived report does not match its delivery");
        const refs = hit?.links ?? linkedPulls(text);
        links.set(sourceSeq, refs);
        if (!recent && text) {
          const report = hit ?? { digest: hashId([text], 64), bytes: Buffer.byteLength(text) };
          archived.set(sourceSeq, report);
          if (!hit && text.trim()) page.missing.push({ seq: sourceSeq, ...report, links: refs });
          page.reports.delete(sourceSeq);
          message.text = "";
        }
      }
      if (!recent) continue;
      remaining -= countTokensUntilOverBudget(text, remaining);
      if (remaining < 0) return tooLong;
      if (role === "user" && message.turnId) recent = false;
    }
    if (shown.length) blocks.push(shown.map(retain));
    if (bytes > historyHeapBytes) return indexFull;
  }
  restrictions.sort((a, b) => a.seq - b.seq);
  const context = deliveryOrder(blocks.reverse().flat());
  const questionRunId = context.findLast((message) => message.role === "assistant")?.turnId ?? reply.turnId!;
  let opening = 0;
  const dialogue = context.map((m, index) => {
    if (m.role === "user" && m.turnId) opening = index;
    return { ...m, opening };
  });
  const fingerprint = hashId(
    [
      JSON.stringify(restrictions.map(({ seq, text }) => [seq, instructions.get(text)!.digest])),
      ...dialogue.map((m) =>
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
  const focus = async (
    reload: (seqs: number[]) => Promise<Map<number, string>>,
    texts: Map<number, string>,
    latest: number,
    reports?: ReadonlySet<number>,
    subjects?: ReadonlySet<number>,
    { verified, comparison }: { verified?: ReadonlyMap<number, number | undefined>; comparison?: boolean } = {},
  ) => {
    const selected = (opening: number) => opening >= latest || subjects?.has(opening) || reports?.has(opening);
    const messages = dialogue.filter((m) => selected(m.opening) || ((reports || comparison) && m.role === "user"));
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
    const lines: string[] = [];
    let rendered = 0;
    const charge = (text: string) => {
      rendered += Buffer.byteLength(text);
      if (rendered > MAX_LLM_REQUEST_BYTES) throw new MergeDecisionError(tooLong.why);
    };
    const prior: Earlier[] = [];
    const remember = (text: string, opening: number) => {
      const last = prior.at(-1);
      if (last?.text === text) {
        last.repeats++;
        return;
      }
      const number = verified?.get(opening);
      const suffix = number && text.endsWith(`#${number}`) ? number : text.slice(text.lastIndexOf(" ") + 1);
      const prefix = text.slice(0, text.length - String(suffix).length);
      prior.push({ text, repeats: 1, prefix, suffix });
    };
    const flush = () => {
      if (!prior.length) return;
      const earlier = compactEarlier(prior);
      let columns = "";
      for (const entry of earlier) {
        if (typeof entry === "string") charge(entry);
        else if ("text" in entry) charge(entry.text);
        else if ("words" in entry) {
          charge(JSON.stringify(entry));
          columns = "; for words, join with spaces taking matching positions in each array or range";
        } else {
          charge(entry.prefix);
          if ("suffixes" in entry) for (const suffix of entry.suffixes) charge(String(suffix));
          else charge(`${entry.first},${entry.last}`);
        }
      }
      lines.push(
        `Earlier instructions from this person (reports omitted; repeat text as counted; append suffixes in order or each integer first through last${columns}): ${JSON.stringify(earlier)}`,
      );
      prior.length = 0;
    };
    if (reports) for (const { text } of restrictions) remember(text, -1);
    for (const m of messages) {
      if (!selected(m.opening)) remember(m.text, m.opening);
      else {
        flush();
        const text = texts.get(m.sourceSeq) ?? m.text;
        charge(text);
        lines.push(`${m.role === "assistant" ? "QM" : "Person"}: ${text}`);
      }
    }
    flush();
    const text = lines.join("\n\n");
    if (Buffer.byteLength(text) > MAX_LLM_REQUEST_BYTES || countTokensUntilOverBudget(text, budget) > budget)
      throw new MergeDecisionError(tooLong.why);
    return text;
  };
  return {
    why: undefined,
    prefix:
      opening > 0
        ? {
            boundary: context[opening]!.sourceSeq,
            messages: context.slice(0, opening),
            links,
            archived,
          }
        : undefined,
    links,
    fingerprint,
    focus,
    questionRunId,
    latestOpening: opening,
    truncated,
    posts: dialogue.filter((m) => m.role === "assistant"),
  };
}

function linkedIdentity(token: Token) {
  if (token.type === "link" && token.text.trim()) return pullLink(token.href)?.ref;
  return;
}

function linkedPulls(text: string) {
  const links: string[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    const ref = linkedIdentity(token);
    if (ref) links.push(ref);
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
      const ref = linkedIdentity(token);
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
