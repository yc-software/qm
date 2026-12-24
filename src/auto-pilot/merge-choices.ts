import { isDeepStrictEqual } from "node:util";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";

const words = new Intl.Segmenter("en", { granularity: "word" });
const units = new Set(
  ["second", "minute", "hour", "day", "week", "month", "year"].flatMap((unit) => [unit, `${unit}s`]),
);

function numericChoice(text: string) {
  const tokens = Array.from(words.segment(text.replaceAll(",", " ")));
  const mentions = [];
  const durations: string[] = [];
  const pins = new Set<string>();
  let start: number | undefined;
  for (const [i, { segment, index, isWordLike }] of tokens.entries()) {
    if (!segment.trim() || ";()[]<>".includes(segment)) start = undefined;
    if (isWordLike || segment === "#") start ??= index;
    if (start === undefined || !isWordLike) continue;
    const digits = segment.startsWith("pr") ? segment.slice(2) : segment;
    if (!digits || ![...digits].every((c) => "0123456789".includes(c))) {
      if (segment.length >= 7 && segment.length <= 40 && [...segment].every((c) => "0123456789abcdef".includes(c)))
        pins.add(segment);
      continue;
    }
    const end = index + segment.length;
    if (text[end] === "/" || text[end] === "#") continue;
    const token = text.slice(start, end);
    const bare = token === segment && digits === segment;
    const unit = tokens[i + 2];
    if (bare && !tokens[i + 1]?.segment.trim() && unit && units.has(unit.segment)) {
      durations.push(text.slice(start, unit.index + unit.segment.length));
      continue;
    }
    mentions.push({ token, bare, start });
    start = undefined;
  }
  return { mentions, durations, pins };
}

export function annotations(parsed: Record<string, unknown>, selected: ReadonlySet<string>, reply: string) {
  const read = (field: string, valid: (ref: string, value: string) => boolean) => {
    const result: Record<string, string> = {};
    const values = parsed[field];
    if (values === undefined) return result;
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error(`invalid ${field}`);
    for (const [id, value] of Object.entries(values)) {
      const ref = id.toLowerCase();
      if (
        !isPullKey(`github.com/${ref}`) ||
        Object.hasOwn(result, ref) ||
        typeof value !== "string" ||
        !valid(ref, value)
      )
        throw new Error(`invalid ${field}`);
      result[ref] = value;
    }
    return result;
  };
  const roles = read("roles", (ref, role) =>
    selected.has(ref) ? role === "selected" || role === "pinned" : role === "excluded",
  );
  const timings = read("timings", (ref, quote) => selected.has(ref) && !!quote.trim() && reply.includes(quote));
  if (parsed.group !== undefined && typeof parsed.group !== "boolean") throw new Error("invalid group");
  return { roles, timings, group: parsed.group === true };
}

export type Restrictions = Record<string, { timing: string | null; pin: string | null }>;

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
  const text = reply.toLowerCase();
  const { mentions, durations, pins } = numericChoice(text);
  const positions: { ref: string; end: number }[] = [];
  const expected = new Set<string>();
  const unknown: typeof mentions = [];
  let ambiguous = false,
    compare = false;
  for (const mention of mentions) {
    const { token, bare } = mention;
    const matches = aliases.get(token) ?? new Set(isPullKey(`github.com/${token}`) ? [token] : []);
    if (bare && !matches.size) unknown.push(mention);
    else if (matches.size !== 1) ambiguous = true;
    for (const ref of matches) {
      positions.push({ ref, end: mention.start + token.length });
      expected.add(ref);
      if (bare) compare ||= !offered.has(ref) || matches.size > 1;
      else {
        named.add(ref);
        offered.add(ref);
      }
    }
  }
  return {
    offered,
    named,
    durations,
    compare,
    resolve(requested: ReadonlySet<string>, { roles, timings, group }: ReturnType<typeof annotations>) {
      const quotes = Object.values(timings).map((q) => q.toLowerCase());
      for (const quote of new Set(quotes)) {
        if (
          quotes.length === requested.size &&
          [...expected].every((ref) => requested.has(ref)) &&
          quotes.every((q) => q === quote)
        )
          continue;
        const at = text.indexOf(quote);
        const preceding = positions.findLast(({ end }) => end <= at);
        if (at !== text.lastIndexOf(quote) || !preceding || timings[preceding.ref]?.toLowerCase() !== quote) return;
      }
      if (
        ambiguous ||
        unknown.some(
          ({ start, token }) =>
            !quotes.some((q) => {
              const at = text.indexOf(q);
              return at === text.lastIndexOf(q) && at <= start && start + token.length <= at + q.length;
            }),
        )
      )
        return;
      if (requested.size > 1 && durations.some((d) => !quotes.some((q) => q.includes(d)))) return;
      if (Object.keys(roles).some((ref) => !expected.has(ref) && !requested.has(ref))) return;
      if (expected.size > 1 && [...expected].some((ref) => !roles[ref])) return;
      const positive = new Set([...expected].filter((ref) => roles[ref] !== "excluded"));
      const exclusion = expected.size > 0 && !positive.size;
      const pinned = Object.keys(roles).filter((ref) => roles[ref] === "pinned");
      if (pins.size !== pinned.length || pins.size > 1 || pinned.some((ref) => expected.size && !expected.has(ref)))
        return;
      if (exclusion && !group) {
        if (expected.size !== 1 || requested.size !== 1) return;
      } else if (expected.size && !isDeepStrictEqual(positive, requested)) {
        if (
          (!exclusion && !pinned.length) ||
          !group ||
          ![...expected].every((ref) => alternatives.has(ref)) ||
          alternatives.size !== 2 ||
          expected.size !== 1 ||
          !isDeepStrictEqual(new Set([...alternatives].filter((ref) => roles[ref] !== "excluded")), requested)
        )
          return;
      }
      const [pin] = pins;
      const restrictions: Restrictions = {};
      for (const ref of requested) {
        const timing = timings[ref];
        restrictions[ref] = {
          timing: timing ? hashId([timing], 64) : null,
          pin: pin && roles[ref] === "pinned" ? hashId([pin], 64) : null,
        };
      }
      const source = group ? "instruction" : "answer";
      return { restrictions, source: exclusion ? source : "either" };
    },
    index:
      earlier.length && !named.size
        ? `Earlier PR mentions in order (repository, then numbers; not a selection): ${JSON.stringify(earlier)}`
        : "",
  };
}
