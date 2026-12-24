import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import type { Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { marked } from "marked";
import { isPullKey } from "./pull-watch.ts";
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
export type HistoryPage = { earlier: Item[]; shown: Messages } | { prefix: HistoryIndex } | { why: string };

export async function projectEvidence(
  reply: Item,
  pages: AsyncIterable<HistoryPage>,
  budget = HISTORY_BUDGET_DEFAULT_TOKENS,
) {
  const blocks: Messages[] = [];
  const restrictions: string[] = [];
  const links = new Map<number, string[]>();
  const archived = new Map<number, Report>();
  let recent = true;
  let remaining = budget;
  for await (const page of pages) {
    if ("why" in page) return page;
    if ("prefix" in page) {
      if (recent || page.prefix.messages.length + blocks.reduce((n, b) => n + b.length, 0) > budget) return tooLong;
      blocks.push(page.prefix.messages);
      for (const { role, sourceSeq } of page.prefix.messages) {
        if (role !== "assistant") continue;
        links.set(sourceSeq, page.prefix.links.get(sourceSeq)!);
        const report = page.prefix.archived.get(sourceSeq);
        if (report) archived.set(sourceSeq, report);
      }
      continue;
    }
    const { earlier, shown } = page;
    if (earlier.length) {
      for (const { text } of visibleMessages(earlier).reverse()) {
        restrictions.push(text);
      }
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
    if (shown.length) blocks.push(shown);
  }
  restrictions.reverse();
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
      JSON.stringify(restrictions),
      ...dialogue.map((m) =>
        JSON.stringify([m.sourceSeq, m.turnId, m.role, archived.get(m.sourceSeq)?.digest ?? m.text]),
      ),
    ],
    64,
  );
  const focus = async (
    reload: (seqs: number[]) => Promise<Map<number, string>>,
    latest: number,
    reports?: ReadonlySet<number>,
    subjects?: ReadonlySet<number>,
    { verified, comparison }: { verified?: ReadonlyMap<number, number | undefined>; comparison?: boolean } = {},
  ) => {
    const selected = (opening: number) => opening >= latest || subjects?.has(opening) || reports?.has(opening);
    const messages = dialogue.filter((m) => selected(m.opening) || ((reports || comparison) && m.role === "user"));
    const missing = messages.filter((m) => archived.has(m.sourceSeq) && !m.text);
    if (missing.reduce((n, m) => n + archived.get(m.sourceSeq)!.bytes, 0) > MAX_LLM_REQUEST_BYTES)
      throw new MergeDecisionError(tooLong.why);
    const texts = await reload(missing.map((m) => m.sourceSeq));
    for (const message of missing) {
      const text = texts.get(message.sourceSeq);
      if (!text || hashId([text], 64) !== archived.get(message.sourceSeq)!.digest)
        throw new MergeDecisionError("the selected report changed or disappeared");
    }
    const lines: string[] = [];
    const prior: (string | { prefix: string; suffixes: number[] })[] = reports ? [...restrictions] : [];
    let previousPrefix: string | undefined;
    const remember = (text: string, opening: number) => {
      const number = verified?.get(opening);
      const prefix = number && text.endsWith(`#${number}`) ? text.slice(0, -String(number).length) : undefined;
      const last = prior.at(-1);
      if (number && prefix && prefix === previousPrefix && last) {
        if (typeof last === "string")
          prior[prior.length - 1] = { prefix, suffixes: [Number(last.slice(prefix.length)), number] };
        else last.suffixes.push(number);
      } else prior.push(text);
      previousPrefix = prefix;
    };
    const flush = () => {
      if (prior.length)
        lines.push(
          `Earlier instructions from this person (intervening reports omitted; join each prefix to each suffix in order, one message per suffix): ${JSON.stringify(prior)}`,
        );
      prior.length = 0;
      previousPrefix = undefined;
    };
    for (const m of messages) {
      if (!selected(m.opening)) remember(m.text, m.opening);
      else {
        flush();
        lines.push(`${m.role === "assistant" ? "QM" : "Person"}: ${texts.get(m.sourceSeq) ?? m.text}`);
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
      opening > 0 && context.length <= budget
        ? { boundary: context[opening]!.sourceSeq, messages: context.slice(0, opening), links, archived }
        : undefined,
    links,
    fingerprint,
    focus,
    questionRunId,
    latestOpening: opening,
    posts: dialogue.filter((m) => m.role === "assistant"),
  };
}

function linkedPulls(text: string) {
  const links: string[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
    if (resource !== "pull" || !number || extra !== undefined) return;
    const ref = `${owner}/${repo}#${number}`;
    if (isPullKey(`github.com/${ref}`)) links.push(ref);
  });
  return links;
}
