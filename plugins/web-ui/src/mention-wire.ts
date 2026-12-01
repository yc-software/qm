export function mentionToken(value: string, caret: number): { start: number; end: number; query: string } | null {
  let start = caret;
  while (start > 0 && /[\p{L}\p{N}_.-]/u.test(value[start - 1]!)) start--;
  if (value[start - 1] !== "@") return null;
  start--;
  if (start > 0 && !" \n\t([{\"'".includes(value[start - 1]!)) return null;
  return { start, end: caret, query: value.slice(start + 1, caret) };
}

function mentionPattern(labels: Iterable<string>): RegExp | null {
  const sorted = [...labels].sort((a, b) => b.length - a.length);
  if (!sorted.length) return null;
  const escaped = sorted.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(^|[\\s([{"'])@(${escaped})(?![\\p{L}\\p{N}_])`, "gu");
}

export function toSlackWire(text: string, wires: Map<string, string>): string {
  const pattern = mentionPattern(wires.keys());
  if (!pattern) return text;
  return text.replace(pattern, (_m, lead: string, label: string) => `${lead}${wires.get(label)}`);
}

export function mentionedLabels(text: string, labels: Iterable<string>): string[] {
  const pattern = mentionPattern(labels);
  if (!pattern) return [];
  return [...new Set([...text.matchAll(pattern)].map((match) => match[2]!))];
}
