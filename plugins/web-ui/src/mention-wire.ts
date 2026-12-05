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

export function wireMentions(text: string): Array<{ at: number; end: number; principalId: string; label: string }> {
  const found: Array<{ at: number; end: number; principalId: string; label: string }> = [];
  for (let at = text.indexOf("<@"); at >= 0; at = text.indexOf("<@", at + 1)) {
    const close = text.indexOf(">", at);
    if (close < 0) break;
    const inner = text.slice(at + 2, close);
    const bar = inner.indexOf("|");
    const principalId = bar < 0 ? inner : inner.slice(0, bar);
    const label = bar < 0 ? "" : inner.slice(bar + 1).trim();
    if (!principalId || [...inner].some((char) => char === "<" || char === "\n") || principalId.includes(" ")) continue;
    found.push({ at, end: close + 1, principalId, label });
    at = close;
  }
  return found;
}

export function plainMentions(
  text: string,
  name: (principalId: string, label: string) => string = (principalId, label) => label || principalId.split("@")[0]!,
): string {
  let out = "";
  let from = 0;
  for (const { at, end, principalId, label } of wireMentions(text)) {
    out += `${text.slice(from, at)}@${name(principalId, label)}`;
    from = end;
  }
  return out + text.slice(from);
}
