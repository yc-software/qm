export interface MentionedPerson {
  principalId: string;
  label: string;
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

export function wirePeople(text: string, people: readonly MentionedPerson[]): string {
  const clean = (label: string) => [...label].filter((char) => !"<>|\n".includes(char)).join("");
  return toSlackWire(
    text,
    new Map(people.map(({ principalId, label }) => [label, `<@${principalId}|${clean(label)}>`])),
  );
}

export function mentionedPeopleOf(value: unknown): MentionedPerson[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const people = value.flatMap((item: unknown) => {
    const { principalId, label } = (item ?? {}) as Partial<Record<keyof MentionedPerson, unknown>>;
    return typeof principalId === "string" && principalId && typeof label === "string" && label
      ? [{ principalId, label }]
      : [];
  });
  return people.length === value.length ? people : null;
}
