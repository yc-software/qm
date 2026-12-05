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

const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;

export function markMentions(text: string, names: readonly string[]): string {
  if (!names.length || !text.includes("@")) return text;
  return text
    .split(CODE)
    .map((part, index) => {
      if (index % 2) return part;
      let out = "";
      let from = 0;
      for (const { at, label } of mentions(part, names)) {
        out += `${part.slice(from, at)}<@${label}>`;
        from = at + 1 + label.length;
      }
      return out + part.slice(from);
    })
    .join("");
}
