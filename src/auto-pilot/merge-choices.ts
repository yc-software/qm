import { isDeepStrictEqual } from "node:util";
import { isPullKey } from "./pull-watch.ts";

const words = new Intl.Segmenter("en", { granularity: "word" });
const units = new Set(
  ["second", "minute", "hour", "day", "week", "month", "year"].flatMap((unit) => [unit, `${unit}s`]),
);

function numericChoice(reply: string) {
  const text = reply.toLowerCase().trimEnd();
  const tokens = Array.from(words.segment(text.replaceAll(",", " ")));
  const mentions = [];
  const durations: string[] = [];
  let start: number | undefined;
  for (const [i, { segment, index, isWordLike }] of tokens.entries()) {
    if (!segment.trim() || ";()[]<>".includes(segment)) start = undefined;
    if (isWordLike || segment === "#") start ??= index;
    if (start === undefined || !isWordLike) continue;
    const digits = segment.startsWith("pr") ? segment.slice(2) : segment;
    if (!digits || ![...digits].every((c) => "0123456789".includes(c))) continue;
    const end = index + segment.length;
    if (text[end] === "/" || text[end] === "#") continue;
    const token = text.slice(start, end);
    const bare = token === segment;
    const unit = tokens[i + 2];
    if (bare && digits === segment && !tokens[i + 1]?.segment.trim() && unit && units.has(unit.segment)) {
      durations.push(text.slice(start, unit.index + unit.segment.length));
      continue;
    }
    mentions.push({ token, bare: bare && segment === digits, start, end });
    start = undefined;
  }
  const [first] = mentions;
  const before = tokens.filter((t) => t.isWordLike && t.index < (first?.start ?? 0));
  const operator = before.at(-1);
  const excluded =
    first &&
    mentions.length === 1 &&
    before.length > 1 &&
    operator?.segment === "not" &&
    text.slice(0, operator.index).trimEnd().endsWith(",") &&
    !tokensAfter(text, first.end);

  return {
    text,
    mentions,
    excluded,
    durations,
    both: before.some((t) => t.segment === "both"),
  };
}

function tokensAfter(text: string, end: number | undefined) {
  return Array.from(words.segment(text.slice(end))).some((t) => t.isWordLike);
}

export function indexChoices(reply: string, reports: ReadonlyMap<number, ReadonlySet<string>>, latest: number) {
  const offered = new Set<string>();
  const named = new Set<string>();
  const alternatives = new Set<string>();
  const aliases = new Map<string, Set<string>>();
  const earlier: [string, ...number[]][] = [];
  for (const [opening, refs] of reports) {
    for (const ref of refs) {
      const [repo, number] = ref.split("#") as [string, string];
      if (opening >= latest) offered.add(ref);
      else {
        const group = earlier.at(-1);
        if (group?.[0] === repo) group.push(Number(number));
        else earlier.push([repo, Number(number)]);
      }
      if (alternatives.has(ref)) continue;
      alternatives.add(ref);
      for (const key of [
        ref,
        number,
        `#${number}`,
        `pr${number}`,
        `pr#${number}`,
        `https://github.com/${repo}/pull/${number}`,
      ]) {
        const matches = aliases.get(key) ?? new Set<string>();
        matches.add(ref);
        aliases.set(key, matches);
      }
    }
  }
  const { text, mentions, durations, excluded, both } = numericChoice(reply);
  const expected = new Set<string>();
  let end: number | undefined;
  let ambiguous = false,
    compare = false;
  const conditions: { ref: string; field: "pin" | "timing"; literal: string }[] = [];
  for (const mention of mentions) {
    const { token, bare, start } = mention;
    if (bare && !aliases.has(token) && conditions.length) continue;
    const matches = aliases.get(token) ?? new Set(isPullKey(`github.com/${token}`) ? [token] : []);
    if (matches.size !== 1) ambiguous = true;
    if (end !== undefined) {
      const separator = text.slice(end, start).trim();
      if (separator !== "," && separator !== "and" && separator !== "&") {
        if (bare && separator.endsWith(",") && text.slice(mention.end).trim())
          for (const ref of matches) conditions.push({ ref, field: "timing", literal: text.slice(mention.end).trim() });
        else ambiguous = true;
      }
    }
    end = mention.end;
    for (const ref of matches) {
      expected.add(ref);
      if (bare) compare ||= !offered.has(ref) || matches.size > 1;
      else {
        named.add(ref);
        offered.add(ref);
      }
    }
  }
  const [only] = expected;
  const group = both && !named.size && alternatives.size === 2 && mentions.length === 1 && expected.size === 1;
  if (group && only && end) {
    const literal = text.slice(end).trim().split(" ").at(-1) ?? "";
    if (literal.length < 7 || ![...literal].every((c) => "0123456789abcdef".includes(c))) ambiguous = true;
    else conditions.push({ ref: only, field: "pin", literal });
  }
  const targets = group ? alternatives : expected;
  if (expected.size > 1 && !conditions.length && tokensAfter(text, end)) ambiguous = true;
  return {
    offered,
    named,
    durations,
    compare: !!excluded || compare,
    answerOnly: !!excluded,
    corroborates: (roles: unknown) => {
      if (!group && !excluded) return true;
      if (!roles || typeof roles !== "object" || !only) return false;
      const role = (roles as Record<string, unknown>)[only];
      return role === (excluded ? "excluded" : "pinned");
    },
    conditions,
    conflicts: (requested: ReadonlySet<string>) =>
      ambiguous ||
      (excluded
        ? requested.size !== 1 || !only || requested.has(only)
        : targets.size > 0 && !isDeepStrictEqual(targets, requested)),
    index:
      earlier.length && !named.size
        ? `Earlier PR mentions in order (repository, then numbers; not a selection): ${JSON.stringify(earlier)}`
        : "",
  };
}
