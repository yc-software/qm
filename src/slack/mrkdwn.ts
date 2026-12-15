import { xmlEscape } from "../util/message-tag.ts";
import { safeChunks, safeCutIndex } from "./safe-cut.ts";
import { perTenant } from "../tenants/cache.ts";
export function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const SLACK_MESSAGE_BLOCKS_MAX = 50;

export function slackLink(url: string | undefined, label: string): string {
  const parsed = url ? URL.parse(url) : null;
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") return label;
  return `<${parsed.href.replaceAll("|", "%7C").replaceAll(">", "%3E")}|${label}>`;
}

export function decodeSlackEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

const RESERVED_MENTION_NAMES = new Set(["here", "channel", "everyone"]);
const WIRE_MENTION = new RegExp(
  String.raw`(?<!<)<+(@\w+|!(?:${[...RESERVED_MENTION_NAMES].join("|")}|subteam\^\w+))(?:\|([^<>]*))?(?:>|(?=<))`,
  "gi",
);

export function mentionedUserIds(text: string): string[] {
  return [...text.matchAll(WIRE_MENTION)].flatMap(([, kind]) => (kind!.startsWith("@") ? [kind!.slice(1)] : []));
}

export function resolveMentions(text: string, nameById: Pick<ReadonlyMap<string, string>, "get"> | undefined): string {
  if (!nameById || !text.includes("<@")) return text;
  return text.replace(WIRE_MENTION, (m, kind: string) => {
    const name = kind.startsWith("@") ? nameById.get(kind.slice(1)) : undefined;
    return name ? `@${name}` : m;
  });
}

const BOLD_SENTINEL = String.fromCharCode(1);
const STASH_OPEN = String.fromCharCode(0);

const MASS_MENTION_KEYS: ReadonlySet<string> = new Set([...RESERVED_MENTION_NAMES].map((name) => `!${name}`));
export function neutralizeMassMentions(text: string): string {
  return neutralizeMentions(text, MASS_MENTION_KEYS);
}

const mentionIndex = perTenant(() => ({
  idByName: new Map<string, string>() as ReadonlyMap<string, string>,
  nameById: new Map<string, string>() as ReadonlyMap<string, string>,
}));
export function setMentionIndex(index: ReadonlyMap<string, string>): void {
  const byId = new Map<string, string>();
  for (const [name, id] of index) if (!byId.has(id)) byId.set(id, name);
  Object.assign(mentionIndex(), { idByName: index, nameById: byId });
}
function neutralizedMention(kind: string, label: string | undefined): string {
  const name = label?.trim().replace(/^@/, "") || "";
  if (kind.startsWith("@")) return `@${name || mentionIndex().nameById.get(kind.slice(1)) || kind.slice(1)}`;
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

export function isReservedMentionName(name: string): boolean {
  return RESERVED_MENTION_NAMES.has(name);
}

const MENTION_SEGMENT = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}_'-]*[\p{L}\p{N}])?`;
const MENTION_WORD = String.raw`${MENTION_SEGMENT}(?:\.${MENTION_SEGMENT})*`;
const PLAIN_MENTION = new RegExp(
  String.raw`(?<![\p{L}\p{N}<@])@(${MENTION_WORD}(?: ${MENTION_WORD}){0,2})(?![/@])`,
  "gu",
);

function armUserMentions(text: string, wrap: (armed: string) => string = (s) => s): string {
  const { idByName } = mentionIndex();
  if (!idByName.size || !text.includes("@")) return text;
  return text.replace(PLAIN_MENTION, (match, name: string) => {
    const words = name.split(" ");
    for (let n = words.length; n >= 1; n--) {
      const candidate = words.slice(0, n).join(" ");
      const key = candidate.toLowerCase();
      if (RESERVED_MENTION_NAMES.has(key)) continue;
      const id = idByName.get(key);
      if (!id) continue;
      if (n < words.length && /^\p{Lu}/u.test(words[n] ?? "")) return match;
      return `${wrap(`<@${id}>`)}${name.slice(candidate.length)}`;
    }
    return match;
  });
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

export function toSlackMrkdwn(md: string): string {
  if (!md) return md;
  const stash: string[] = [];
  const keep = (s: string): string => `${STASH_OPEN}${stash.push(s) - 1}${STASH_OPEN}`;

  let text = md.replaceAll(STASH_OPEN, "").replace(/\r\n/g, "\n");

  text = stashFencedBlocks(text, keep);
  text = text.replace(/`[^`\n]+`/g, keep);
  text = neutralizeMassMentions(text);

  text = reformatTables(text, keep);

  text = text.replace(
    /\\.|!?\[((?:[^[\]\n\\]|\\.|\[(?:[^[\]\n\\]|\\.)*\](?!\())*)\]\(\s*<?((?:[^()\s>]|\([^()\s>]*\))+)>?(?:\s+"[^"]*")?\s*\)/g,
    (escaped, written: string | undefined, url) => {
      if (written === undefined) return escaped;
      const label = written.replaceAll("\\[", "[").replaceAll("\\]", "]");
      return keep(label ? `<${url}|${label}>` : `<${url}>`);
    },
  );

  text = text.replace(/<(?:https?:\/\/|mailto:|[@#!])[^<>\n\x00]*>/g, keep);
  text = text.replace(/(?<![a-zA-Z0-9])https?:\/\/[^\s<>|\x00\x01]+/g, (url) => {
    const kept = trimUrlTail(url);
    return keep(`<${kept}>`) + url.slice(kept.length);
  });

  text = armUserMentions(text, keep);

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
  const restore = (s: string): string =>
    s.replace(new RegExp(`${STASH_OPEN}(\\d+)${STASH_OPEN}`, "g"), (_m, i) => restore(stash[Number(i)] ?? ""));

  return restore(text);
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
