import { xmlEscape } from "../util/message-tag.ts";
import { safeChunks, safeCutIndex } from "./safe-cut.ts";
import { perTenant } from "../tenants/cache.ts";
export function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function decodeSlackEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

const SLACK_MENTION = /(?<!<)<+@([A-Z0-9]+)(?:\|([^<>]*))?(?:>|(?=<))/g;

export function resolveMentionsInText(text: string, lookup: (id: string) => string | undefined): string {
  return text.replace(SLACK_MENTION, (_m, id: string, label?: string) => {
    const name = (label && label.trim()) || lookup(id);
    return name ? `@${name}` : `@${id}`;
  });
}

export function mentionedUserIds(text: string): string[] {
  return [...text.matchAll(SLACK_MENTION)].map((m) => m[1]!);
}

export function resolveMentions(
  text: string,
  nameById: ReadonlyMap<string, string> | undefined,
  opts?: { includeIds?: boolean; omitId?: string },
): string {
  if (!nameById || !text.includes("<@")) return text;
  return text.replace(SLACK_MENTION, (m, id) => {
    const name = nameById.get(id);
    if (!name) return m;
    return opts?.includeIds && id !== opts.omitId ? `@${name} (<@${id}>)` : `@${name}`;
  });
}

export function stripMentionIds(text: string): string {
  if (!text.includes(" (<@")) return text;
  let out = "";
  let pos = 0;
  for (const m of text.matchAll(SLACK_MENTION)) {
    const i = m.index!;
    if (i >= 2 && text[i - 2] === " " && text[i - 1] === "(" && text[i + m[0].length] === ")") {
      out += text.slice(pos, i - 2);
      pos = i + m[0].length + 1;
    }
  }
  return pos === 0 ? text : out + text.slice(pos);
}

const BOLD_SENTINEL = String.fromCharCode(1);
const STASH_OPEN = String.fromCharCode(0);

const MASS_MENTION = /(?<!<)<+!(here|channel|everyone)(?:\|[^<>]*)?(?:>|(?=<))/gi;
export function neutralizeMassMentions(text: string): string {
  return text.replace(MASS_MENTION, (_m, word: string) => `@\u200b${word.toLowerCase()}`);
}

const mentionNames = perTenant(() => ({ byId: new Map<string, string>() as ReadonlyMap<string, string> }));
export function setMentionNames(byId: ReadonlyMap<string, string>): void {
  mentionNames().byId = byId;
}
const WIRE_MENTION = /(?<!<)<+(@[UW]\w+|!(?:here|channel|everyone|subteam\^\w+))(?:\|([^<>]*))?(?:>|(?=<))/gi;

function neutralizedMention(kind: string, label: string | undefined): string {
  const name = label?.trim().replace(/^@/, "") || "";
  if (kind.startsWith("@")) return `@${name || mentionNames().byId.get(kind.slice(1)) || kind.slice(1)}`;
  const command = kind.slice(1);
  if (command.toLowerCase().startsWith("subteam^")) return `@${name || command.slice("subteam^".length)}`;
  return `@\u200b${command.toLowerCase()}`;
}

export function wireMentionKeys(text: string): Set<string> {
  return new Set([...text.matchAll(WIRE_MENTION)].map((m) => m[1]!.toLowerCase()));
}

export function neutralizeMentions(text: string, only?: ReadonlySet<string>): string {
  return text.replace(WIRE_MENTION, (m, kind: string, label?: string) =>
    only && !only.has(kind.toLowerCase()) ? m : neutralizedMention(kind, label),
  );
}

const TILDE_OPENER = /^[ \t]*~{3,}[^\n]*$/m;
const TILDE_CLOSER = /^[ \t]*~{3,}[ \t]*$/m;

function nextLineMatch(text: string, from: number, re: RegExp): { start: number; end: number } | undefined {
  const scoped = new RegExp(re.source, "gm");
  scoped.lastIndex = from;
  const m = scoped.exec(text);
  return m ? { start: m.index, end: m.index + m[0].length } : undefined;
}

function stashFencedBlocks(text: string, keep: (s: string) => string): string {
  let out = "";
  let i = 0;
  let tildesExhausted = !text.includes("~~~");
  let tilde: { start: number; end: number } | undefined;
  while (i < text.length) {
    const backtick = text.indexOf("```", i);
    if (!tildesExhausted && (tilde === undefined || tilde.start < i)) {
      tilde = nextLineMatch(text, i, TILDE_OPENER);
      tildesExhausted = tilde === undefined;
    }
    if (tilde === undefined && backtick < 0) break;
    if (backtick >= 0 && (tilde === undefined || backtick < tilde.start)) {
      const close = text.indexOf("```", backtick + 3);
      if (close < 0) break;
      out += text.slice(i, backtick) + keep(text.slice(backtick, close + 3));
      i = close + 3;
      continue;
    }
    const opener = tilde!;
    const closer = opener.end < text.length ? nextLineMatch(text, opener.end + 1, TILDE_CLOSER) : undefined;
    if (closer === undefined) {
      tildesExhausted = true;
      tilde = undefined;
      continue;
    }
    const info = text.slice(opener.start, opener.end).replace(/^[ \t]*~+/, "");
    const body = text.slice(opener.end + 1, closer.start);
    const block = text.slice(opener.start, closer.end);
    out += text.slice(i, opener.start);
    out += keep(body.includes("```") ? block : "```" + info + "\n" + body + "```");
    i = closer.end;
  }
  return out + text.slice(i);
}

const stashCode = (md: string, keep: (s: string) => string): string =>
  stashFencedBlocks(md.replaceAll("\r\n", "\n"), keep).replace(/`[^`\n]+`/g, keep);

const BEFORE_TYPED_AT = " \t\n([{\"'*_~>";
const AFTER_TYPED_NAME = " \t\n,;:!?)]}\"'’”—–…";
const CLOSING_MARKS = "._*~";

export function typedMentions<T extends { name: string }>(text: string, people: readonly T[]): T[] {
  const prose = stashCode(text, () => " ").toLowerCase();
  const names = people.map((p) => p.name.toLowerCase());
  const ends = (i: number): boolean =>
    i >= prose.length || AFTER_TYPED_NAME.includes(prose[i]!) || (CLOSING_MARKS.includes(prose[i]!) && ends(i + 1));
  const found = new Set<T>();
  for (let at = prose.indexOf("@"); at >= 0; at = prose.indexOf("@", at + 1)) {
    if (at > 0 && !BEFORE_TYPED_AT.includes(prose[at - 1]!)) continue;
    const named = names.flatMap((n, i) => (prose.startsWith(n, at + 1) && ends(at + 1 + n.length) ? [i] : []));
    const length = Math.max(...named.map((i) => names[i]!.length));
    for (const i of named) if (names[i]!.length === length) found.add(people[i]!);
  }
  return [...found];
}

export function toSlackMrkdwn(md: string): string {
  if (!md) return md;
  const stash: string[] = [];
  const keep = (s: string): string => `${STASH_OPEN}${stash.push(s) - 1}${STASH_OPEN}`;

  let text = stashCode(md, keep);
  text = neutralizeMassMentions(text);

  text = reformatTables(text, keep);

  text = text.replace(/!?\[([^[\]\n]*)\]\(\s*<?([^()\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_m, label, url) =>
    keep(label ? `<${url}|${label}>` : `<${url}>`),
  );

  text = text.replace(/<(?:https?:\/\/|mailto:|[@#!])[^<>\n\x00]*>/g, keep);
  text = text.replace(/(?<![a-zA-Z0-9])https?:\/\/[^\s<>|\x00\x01]+/g, (url) => {
    const kept = trimUrlTail(url);
    return keep(`<${kept}>`) + url.slice(kept.length);
  });

  text = text.replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, "──────────");

  text = text.replace(/\*\*(?!\s)((?:[^*\n]|\*(?!\*))+?)(?<!\s)\*\*/g, `${BOLD_SENTINEL}$1${BOLD_SENTINEL}`);
  text = text.replace(/__(?!\s)((?:[^_\n]|_(?!_))+?)(?<!\s)__/g, `${BOLD_SENTINEL}$1${BOLD_SENTINEL}`);

  text = text.replace(/~~(?!\s)((?:[^~\n]|~(?!~))+?)(?<!\s)~~/g, "~$1~");

  text = text.replace(
    /^[ \t]*#{1,6}[ \t]+(.+)$/gm,
    (_m, h: string) => `${BOLD_SENTINEL}${headingTitle(h).replaceAll(BOLD_SENTINEL, "")}${BOLD_SENTINEL}`,
  );

  text = text.replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ");

  text = text.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![*\w])/g, "$1_$2_");

  text = text.replaceAll(BOLD_SENTINEL, "*");
  text = text.replace(new RegExp(`${STASH_OPEN}(\\d+)${STASH_OPEN}`, "g"), (_m, i) => stash[Number(i)] ?? "");

  return text;
}

function headingTitle(rest: string): string {
  const trimmed = rest.trimEnd();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "#") end--;
  if (end === trimmed.length || (end > 0 && trimmed[end - 1] !== " " && trimmed[end - 1] !== "\t")) return trimmed;
  return trimmed.slice(0, end).trimEnd() || trimmed;
}

const URL_CLOSER_OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const URL_BRACKETS = new Set([...Object.keys(URL_CLOSER_OPENER), ...Object.values(URL_CLOSER_OPENER)]);

function trimUrlTail(url: string): string {
  const counts = new Map<string, number>();
  for (const ch of url) {
    if (URL_BRACKETS.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1]!;
    const opener = URL_CLOSER_OPENER[ch];
    const unbalanced = opener !== undefined && (counts.get(ch) ?? 0) > (counts.get(opener) ?? 0);
    if (!"*_~.,;:!?'\"".includes(ch) && !unbalanced) break;
    if (opener !== undefined) counts.set(ch, counts.get(ch)! - 1);
    end--;
  }
  return url.slice(0, end);
}

const stripEdgePipes = (t: string): string => t.replace(/^\s*\|/, "").replace(/\|\s*$/, "");
const splitTableRow = (line: string): string[] =>
  stripEdgePipes(line.trim())
    .split("|")
    .map((c) => c.trim());
const looksLikeTableRow = (line: string | undefined): boolean =>
  line != null && line.includes("|") && line.trim().length > 0;

function isTableDelimiter(line: string | undefined): boolean {
  if (line == null || !line.includes("-")) return false;
  const cells = stripEdgePipes(line.trim()).split("|");
  return cells.length >= 1 && cells.every((c) => /^\s*:?-+:?\s*$/.test(c));
}

function renderAlignedTable(rows: string[][]): string {
  const ncols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: ncols }, (_, c) => Math.max(1, ...rows.map((r) => (r[c] ?? "").length)));
  const fmtRow = (r: string[]): string =>
    widths
      .map((w, c) => (r[c] ?? "").padEnd(w))
      .join(" | ")
      .trimEnd();
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const [head, ...body] = rows;
  return [fmtRow(head ?? []), sep, ...body.map(fmtRow)].join("\n");
}

function reformatTables(text: string, keep: (s: string) => string): string {
  if (!text.includes("|")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (looksLikeTableRow(lines[i]) && isTableDelimiter(lines[i + 1])) {
      const rows: string[][] = [splitTableRow(lines[i]!)];
      let j = i + 2;
      for (; j < lines.length && looksLikeTableRow(lines[j]); j++) rows.push(splitTableRow(lines[j]!));
      out.push(keep("```\n" + renderAlignedTable(rows) + "\n```"));
      i = j - 1;
    } else {
      out.push(lines[i]!);
    }
  }
  return out.join("\n");
}

export function plainContext(text: string): Record<string, unknown> {
  return { type: "plain_text", text, emoji: false };
}

export function blocksWithContext(
  text: string,
  context: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return [...(text.trim() ? slackSectionBlocks(text) : []), { type: "context", elements: context }];
}

export function slackSectionBlocks(text: string, opts?: { code?: boolean }): Array<Record<string, unknown>> {
  if (!opts?.code)
    return safeChunks(text, 2_900).map((chunk) => ({ type: "section", text: { type: "mrkdwn", text: chunk } }));
  const blocks: Array<Record<string, unknown>> = [];
  let rest = text.replace(/`/g, "'");
  while (rest) {
    let cut = rest.length > 2_800 ? safeCutIndex(rest, 2_800) : rest.length;
    while (xmlEscape(rest.slice(0, cut)).length > 2_990) cut = safeCutIndex(rest, Math.floor(cut * 0.8));
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `\`\`\`${xmlEscape(rest.slice(0, cut))}\`\`\`` } });
    rest = rest.slice(cut);
  }
  return blocks;
}
