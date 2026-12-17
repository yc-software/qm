import { slackWireToPlain, splitOnce, stripSlackDirectives, wireTokens } from "./slack-text.ts";

export function mentionToken(value: string, caret: number): { start: number; end: number; query: string } | null {
  let start = caret;
  while (start > 0 && /[\p{L}\p{N}_.-]/u.test(value[start - 1]!)) start--;
  if (value[start - 1] !== "@") return null;
  start--;
  if (start > 0 && !" \n\t([{\"'".includes(value[start - 1]!)) return null;
  return { start, end: caret, query: value.slice(start + 1, caret) };
}

const OPENERS = "([{\"'";
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const wordChar = (char: string) => char === "_" || [...words.segment(char)][0]?.isWordLike === true;

export function mentions(text: string, labels: Iterable<string>): Array<{ at: number; label: string }> {
  const longestFirst = [...labels].sort((a, b) => b.length - a.length);
  const found: Array<{ at: number; label: string }> = [];
  let at = text.indexOf("@");
  while (at >= 0) {
    const before = text[at - 1] ?? " ";
    const label =
      !before.trim() || OPENERS.includes(before)
        ? longestFirst.find(
            (candidate) => text.startsWith(candidate, at + 1) && !wordChar(text[at + 1 + candidate.length] ?? ""),
          )
        : undefined;
    if (label) found.push({ at, label });
    at = text.indexOf("@", at + 1 + (label?.length ?? 0));
  }
  return found;
}

export function toSlackWire(text: string, wires: Map<string, string>): string {
  let wire = "";
  let from = 0;
  for (const { at, label } of mentions(text, wires.keys())) {
    wire += text.slice(from, at) + wires.get(label);
    from = at + 1 + label.length;
  }
  return wire + text.slice(from);
}

export function mentionWire(principalId: string, label: string): string {
  return `<@${principalId}|${[...label].filter((char) => !"<>|\n".includes(char)).join("")}>`;
}

function wireMentions(text: string): Array<{ at: number; end: number; principalId: string; label: string }> {
  return wireTokens(text).flatMap(({ at, end, inner }) => {
    if (!inner.startsWith("@")) return [];
    const [principalId, label] = splitOnce(inner.slice(1), "|");
    return principalId && !principalId.includes(" ") ? [{ at, end, principalId, label: label?.trim() ?? "" }] : [];
  });
}

export function mentionName(principalId: string, label: string): string {
  return label || principalId.split("@")[0]!;
}

export function replaceMentions(text: string, render: (principalId: string, label: string) => string): string {
  let out = "";
  let from = 0;
  for (const { at, end, principalId, label } of wireMentions(text)) {
    out += text.slice(from, at) + render(principalId, label);
    from = end;
  }
  return out + text.slice(from);
}

export function plainMentions(
  text: string,
  name: (principalId: string, label: string) => string = mentionName,
): string {
  return replaceMentions(text, (principalId, label) => `@${name(principalId, label)}`);
}

export function copyableText(
  role: string,
  raw: string,
  slack: boolean,
  name: (principalId: string, label: string) => string = mentionName,
): string {
  if (!slack) return plainMentions(raw, name);
  return role === "user" || role === "user-with-attachments" ? slackWireToPlain(raw) : stripSlackDirectives(raw);
}
