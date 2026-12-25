import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import type { Item } from "../sessions/items.ts";
import type { visibleMessages } from "../sessions/session-share.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { marked, type Token } from "marked";
import { isPullKey } from "./pull-watch.ts";
import { unboundReportNumber } from "./merge-choices.ts";
import { hashId } from "../util/crypto.ts";
import { MergeDecisionError } from "./merge-intent.ts";

const tooLong = { why: "the selected evidence exceeds the policy model's history budget" } as const;
type Messages = ReturnType<typeof visibleMessages>;
type Report = { digest: string; bytes: number };
interface HistoryIndex {
  boundary: number;
  messages: Messages;
  links: Map<number, string[]>;
  archived: Map<number, Report>;
}
export type HistoryPage =
  | { earlier: { seq: number; text: string }[]; shown: Messages; truncated: boolean }
  | { prefix: HistoryIndex }
  | { why: string };

export async function projectEvidence(
  reply: Item,
  pages: AsyncIterable<HistoryPage>,
  budget = HISTORY_BUDGET_DEFAULT_TOKENS,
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
    bytes += Buffer.byteLength(text);
    if (bytes <= MAX_LLM_REQUEST_BYTES) {
      const digest = hashId([JSON.stringify(text)], 64);
      bytes += digest.length;
      instructions.set(text, { text, digest });
    }
    return text;
  };
  const retain = (message: Messages[number]) => {
    const { text, role, sourceSeq, turnId, attachmentIds } = message;
    const report = archived.get(sourceSeq);
    bytes += 4 * Float64Array.BYTES_PER_ELEMENT + Buffer.byteLength(turnId ?? "");
    for (const id of attachmentIds ?? []) bytes += Buffer.byteLength(id) + 1;
    if (role === "user") return { ...message, text: instruction(text) };
    bytes += Buffer.byteLength(text) + (report?.digest.length ?? 0);
    for (const link of links.get(sourceSeq)!) bytes += Buffer.byteLength(link);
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
      if (bytes > MAX_LLM_REQUEST_BYTES) return tooLong;
      continue;
    }
    const { earlier, shown } = page;
    truncated ||= page.truncated;
    for (const { seq, text } of earlier) {
      bytes += Float64Array.BYTES_PER_ELEMENT;
      restrictions.push({ seq, text: instruction(text) });
    }
    for (let i = shown.length - 1; i >= 0; i--) {
      const message = shown[i]!;
      const { role, text, sourceSeq } = message;
      if (role === "assistant") links.set(sourceSeq, linkedPulls(text));
      if (!recent && role === "assistant" && text) {
        archived.set(sourceSeq, { digest: hashId([text], 64), bytes: Buffer.byteLength(text) });
        message.text = "";
      }
      if (!recent) continue;
      remaining -= countTokensUntilOverBudget(text, remaining);
      if (remaining < 0) return tooLong;
      if (role === "user" && message.turnId) recent = false;
    }
    if (shown.length) blocks.push(shown.map(retain));
    if (bytes > MAX_LLM_REQUEST_BYTES) return tooLong;
  }
  restrictions.sort((a, b) => a.seq - b.seq);
  const context = blocks
    .reverse()
    .flat()
    .sort((a, b) => a.deliveredSeq - b.deliveredSeq);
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
    const prior: (string | { prefix: string; suffixes: number[] } | { text: string; repeats: number })[] = [];
    let previousPrefix: string | undefined;
    const remember = (text: string, opening: number) => {
      const number = verified?.get(opening);
      const prefix = number && text.endsWith(`#${number}`) ? text.slice(0, -String(number).length) : undefined;
      const last = prior.at(-1);
      if (last === text) prior[prior.length - 1] = { text, repeats: 2 };
      else if (last && typeof last !== "string" && "repeats" in last && last.text === text) last.repeats++;
      else if (
        number &&
        prefix &&
        prefix === previousPrefix &&
        last &&
        (typeof last === "string" || "suffixes" in last)
      ) {
        if (typeof last === "string")
          prior[prior.length - 1] = { prefix, suffixes: [Number(last.slice(prefix.length)), number] };
        else last.suffixes.push(number);
      } else {
        charge(text);
        prior.push(text);
      }
      previousPrefix = prefix;
    };
    const flush = () => {
      if (prior.length)
        lines.push(
          `Earlier instructions from this person (reports omitted; repeats counts consecutive copies; join prefixes to suffixes in order): ${JSON.stringify(prior)}`,
        );
      prior.length = 0;
      previousPrefix = undefined;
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

function pullLink(token: Token) {
  if (token.type !== "link" || !token.text.trim()) return;
  const url = URL.parse(token.href);
  if (url?.origin !== "https://github.com") return;
  const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
  if (resource !== "pull" || !number || extra !== undefined) return;
  const ref = `${owner}/${repo}#${number}`;
  if (isPullKey(`github.com/${ref}`)) return ref;
}

function linkedPulls(text: string) {
  const links: string[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    const ref = pullLink(token);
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
      const ref = pullLink(token);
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
