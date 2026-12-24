import { isDeepStrictEqual } from "node:util";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";

const words = new Intl.Segmenter("en", { granularity: "word" });
const units = new Set(
  ["second", "minute", "hour", "day", "week", "month", "year"].flatMap((unit) => [unit, `${unit}s`]),
);

const meridiems = ["am", "pm", "a.m", "p.m"];
const decimal = (value: string) => !!value && [...value].every((c) => "0123456789".includes(c));
const mergeVerb = (word?: string) => word === "merge" || word === "land" || word === "ship";
const choiceWords = (text: string) =>
  Array.from(words.segment(text.replaceAll(",", " ").replaceAll("\u202f", " ").replaceAll("\u00a0", " ")));

function numericPrefix(segment: string) {
  const split = [...segment].findIndex((c) => !"0123456789".includes(c));
  if (split > 0) return segment.slice(0, split);
  return;
}

function numericChoice(text: string) {
  const tokens = choiceWords(text);
  const mentions = [];
  const durations: string[] = [];
  const pins = new Set<string>();
  let start: number | undefined;
  let consumed = 0;
  for (const [i, { segment, index, isWordLike }] of tokens.entries()) {
    if (index < consumed) continue;
    if (!segment.trim() || ";()[]<>".includes(segment)) start = undefined;
    if (isWordLike || segment === "#") start ??= index;
    if (start === undefined || !isWordLike) continue;
    if (
      segment.length >= 7 &&
      segment.length <= 40 &&
      !decimal(segment) &&
      [...segment].every((c) => "0123456789abcdef".includes(c))
    ) {
      pins.add(segment);
      continue;
    }
    const hour = start === index ? numericPrefix(segment) : undefined;
    const digits = hour ?? (segment.startsWith("pr") ? segment.slice(2) : segment);
    if (!decimal(digits)) continue;
    const end = index + (hour ?? segment).length;
    if (text[end] === "/" || text[end] === "#") continue;
    const token = text.slice(start, end);
    const bare = token === digits;
    const unit = tokens[i + 2];
    if (bare && !hour && !tokens[i + 1]?.segment.trim() && unit && units.has(unit.segment)) {
      durations.push(text.slice(start, unit.index + unit.segment.length));
      continue;
    }
    let clockEnd = hour ? index + segment.length : undefined;
    if (bare && !hour) {
      let j = i;
      while (tokens[j + 1]?.segment === ":" && tokens[j + 2]?.isWordLike) {
        const part = tokens[j + 2]!;
        if (!decimal(part.segment.charAt(0))) break;
        clockEnd = part.index + part.segment.length;
        j += 2;
        if (!decimal(part.segment)) break;
      }
      const marker = tokens[j + 2];
      if (!tokens[j + 1]?.segment.trim() && marker && meridiems.includes(marker.segment))
        clockEnd = marker.index + marker.segment.length;
    }
    consumed = clockEnd ?? end;
    const prefix = !tokens[i - 1]?.segment.trim() ? tokens[i - 2]?.segment : undefined;
    const separator = text.slice(tokens[i - 1]?.index ?? start, start);
    const prefixed = prefix === "pr";
    const listed = separator.includes(",") || prefix === "and" || prefix === "or";
    const previous = tokens[i - 4]?.segment;
    const modified = prefix === "only" || prefix === "just";
    const verb = modified ? previous : prefix;
    const direct = mergeVerb(verb);
    const exception = (prefix === "except" || prefix === "but") && (previous === "all" || previous === "both");
    const reference: boolean = mentions.length
      ? listed || direct
      : direct || exception || !text.slice(0, modified ? tokens[i - 2]?.index : start).trim();
    mentions.push({ token, bare: bare && (!prefixed || !!clockEnd), reference, start, end, clockEnd });
    start = undefined;
  }
  return { mentions, durations, pins };
}

function commandPrefix(prefix: string, group: boolean, exclusion: boolean) {
  const parts = choiceWords(prefix)
    .filter((part) => part.isWordLike)
    .map((part) => part.segment);
  if (parts.at(-1) === "pr") parts.pop();
  if (exclusion && !group) {
    if (parts.pop() !== "not" || parts.shift() !== "yes") return false;
    if (parts[0] === "to") parts.shift();
    if (parts[0] === "that") parts.shift();
    return !parts.length || (parts.length === 1 && parts[0] === "one");
  }
  if (group) {
    if (!["but", "except"].includes(parts.pop() ?? "")) return false;
    if (!["both", "all"].includes(parts.pop() ?? "")) return false;
  }
  if (parts.at(-1) === "only" || parts.at(-1) === "just") parts.pop();
  if (!parts.length) return true;
  if (!mergeVerb(parts.pop())) return false;
  if (parts.at(-1) === "please") parts.pop();
  if (parts.at(-1) === "you" && ["can", "could", "would"].includes(parts.at(-2) ?? "")) parts.splice(-2);
  if (parts.at(-1) === "actually") parts.pop();
  return !parts.length;
}

function unboundQualifier(
  tail: string,
  pin: string | undefined,
  listed: boolean,
  immediate?: { left: number; right: number },
) {
  const parts = choiceWords(tail).filter((part) => part.isWordLike);
  if (listed && parts.at(-1)?.segment.toLowerCase() === "pr") parts.pop();
  if (listed && mergeVerb(parts.at(-1)?.segment.toLowerCase())) parts.pop();
  const remaining = parts.filter(({ segment, index }, i) => {
    const word = segment.toLowerCase();
    if (immediate && index >= immediate.left && index + segment.length <= immediate.right) {
      if (word === "immediately") return false;
      const next = parts[i + 1];
      if (
        word === "right" &&
        next?.segment.toLowerCase() === "now" &&
        next.index + next.segment.length <= immediate.right
      )
        return false;
    }
    if (pin && (word === pin || (word === "at" && parts[i + 1]?.segment.toLowerCase() === pin))) return false;
    if (listed && i === parts.length - 1 && (word === "and" || word === "or")) return false;
    return word !== "now" && word !== "please" && word !== "only";
  });
  const first = remaining[0],
    last = remaining.at(-1);
  if (!first || !last) return;
  if (remaining.length === 2 && first.segment.toLowerCase() === "if" && last.segment.toLowerCase() === "green") return;
  return tail.slice(first.index, last.index + last.segment.length);
}

export class InvalidDecision extends Error {}

export function annotations(parsed: Record<string, unknown>, selected: ReadonlySet<string>, reply: string) {
  const read = (field: string, valid: (ref: string, value: string) => boolean) => {
    const result: Record<string, string> = {};
    const values = parsed[field];
    if (values === undefined) return result;
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new InvalidDecision(`invalid ${field}`);
    for (const [id, value] of Object.entries(values)) {
      const ref = id.toLowerCase();
      if (
        !isPullKey(`github.com/${ref}`) ||
        Object.hasOwn(result, ref) ||
        typeof value !== "string" ||
        !valid(ref, value)
      )
        throw new InvalidDecision(`invalid ${field}`);
      result[ref] = value;
    }
    return result;
  };
  const roles = read("roles", (ref, role) =>
    selected.has(ref) ? role === "selected" || role === "pinned" : role === "excluded",
  );
  const literal = (ref: string, quote: string) => selected.has(ref) && !!quote.trim() && reply.includes(quote);
  const timings = read("timings", literal);
  const immediate = read("immediate", (ref, quote) => !timings[ref] && literal(ref, quote));
  const pins = read("pins", (ref, quote) => roles[ref] === "pinned" && literal(ref, quote));
  if (parsed.group !== undefined && typeof parsed.group !== "boolean") throw new InvalidDecision("invalid group");
  return { roles, timings, immediate, pins, group: parsed.group === true };
}

export type Restrictions = Record<string, { timing: string | null; pin: string | null }>;

export function indexChoices(reply: string, reports: ReadonlyMap<number, Iterable<string>>, latest: number) {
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
  let compare = false;
  const candidates = mentions.map(({ token, bare, reference, start, end, clockEnd }) => {
    const matches = aliases.get(token) ?? new Set(isPullKey(`github.com/${token}`) ? [token] : []);
    for (const ref of matches) {
      if (bare) compare ||= !offered.has(ref) || matches.size > 1;
      else {
        named.add(ref);
        offered.add(ref);
      }
    }
    return { bare, reference, start, end, clockEnd, matches };
  });
  return {
    offered,
    named,
    durations,
    compare,
    resolve(
      requested: ReadonlySet<string>,
      { roles, timings, immediate, pins: revisions, group }: ReturnType<typeof annotations>,
    ) {
      const boundaries = new Set(Array.from(words.segment(text), ({ index }) => index)).add(text.length);
      const span = (value: string, start = 0, end = text.length) => {
        const quote = value.toLowerCase();
        const clause = text.slice(start, end);
        const at = clause.indexOf(quote);
        if (at < 0 || at !== clause.lastIndexOf(quote)) return;
        const left = start + at,
          right = left + quote.length;
        if (boundaries.has(left) && boundaries.has(right)) return { left, right };
      };
      const quotes = Object.values(timings).map((q) => q.toLowerCase());
      const expected = new Set<string>();
      const numbers: typeof candidates = [];
      const positions = candidates.filter((candidate) => {
        const { bare, start, end, matches } = candidate;
        if (!bare) return true;
        const scheduled = quotes.some((quote) => {
          const left = text.lastIndexOf(quote, start);
          return (
            left >= 0 && left + quote.length >= end && quote.trim().length > end - start && quote.trim() !== text.trim()
          );
        });
        if (candidate.reference && matches.size && !scheduled && !candidate.clockEnd) return true;
        numbers.push(candidate);
        return false;
      });
      for (const { matches, bare } of positions) {
        if (matches.size !== 1) return "ambiguous-identifier";
        const ref = matches.values().next().value!;
        if (bare && expected.has(ref)) return "unbound-number";
        expected.add(ref);
      }
      if (!expected.size && numbers.some(({ matches }) => matches.size) && !isDeepStrictEqual(requested, alternatives))
        return "unbound-timing";
      const bound = (ref: string, value: string) => {
        for (const [i, position] of positions.entries()) {
          if (!position.matches.has(ref)) continue;
          const match = span(value, position.end, positions[i + 1]?.start);
          if (match) return match;
        }
        return;
      };
      const shared =
        quotes.length === requested.size &&
        new Set(quotes).size === 1 &&
        [...expected].every((ref) => requested.has(ref));
      const windows: { left: number; right: number }[] = [];
      if (quotes.length) {
        const common = shared ? span(quotes[0]!) : undefined;
        if (common && positions.length && common.left < positions.at(-1)!.end && common.right > positions[0]!.start)
          return "timing-binding";
        for (const ref of requested) {
          const quote = timings[ref] ?? immediate[ref];
          const match = common ?? (quote && bound(ref, quote));
          if (!match) return "timing-binding";
          if (timings[ref]) windows.push(match);
        }
      }
      if (
        numbers.some(
          ({ start, end, clockEnd }) => !windows.some(({ left, right }) => left <= start && (clockEnd ?? end) <= right),
        )
      )
        return "unaccounted-number";
      if (requested.size > 1 && durations.some((d) => !quotes.some((q) => q.includes(d)))) return "missing-duration";
      if (Object.keys(roles).some((ref) => !expected.has(ref) && !requested.has(ref))) return "unknown-role";
      if (expected.size > 1 && [...expected].some((ref) => !roles[ref])) return "missing-role";
      const positive = new Set([...expected].filter((ref) => roles[ref] !== "excluded"));
      const exclusion = expected.size > 0 && !positive.size;
      const pinned = Object.keys(roles).filter((ref) => roles[ref] === "pinned");
      if (!isDeepStrictEqual(pins, new Set(Object.values(revisions).map((pin) => pin.toLowerCase())))) return "pin-set";
      const implicitPin = !group && !expected.size && requested.size === 1 && pinned.length === 1;
      for (const ref of pinned) {
        const pin = revisions[ref];
        if (!pin || (!implicitPin && !bound(ref, pin))) return "pin-binding";
      }
      const uncovered = (start: number, end = text.length) => {
        const window = windows.find(({ left, right }) => left >= start && right <= end);
        return window
          ? text.slice(start, window.left) + " ".repeat(window.right - window.left) + text.slice(window.right, end)
          : reply.slice(start, end);
      };
      let qualifier: string | undefined;
      const seen = new Set<string>();
      for (const [i, { matches, end }] of positions.entries()) {
        const ref = matches.values().next().value!;
        seen.add(ref);
        const next = positions[i + 1];
        const following = next?.matches.values().next().value;
        const phrase = immediate[ref];
        const now = phrase && span(phrase, end, next?.start);
        const residual = unboundQualifier(
          uncovered(end, next?.start),
          revisions[ref]?.toLowerCase(),
          !!next,
          now ? { left: now.left - end, right: now.right - end } : undefined,
        );
        if (!residual) continue;
        const connector = residual.toLowerCase();
        if (following && roles[following] === "excluded" && connector === "but leave") continue;
        if (following && seen.has(following) && connector === "starting with") continue;
        if (roles[ref] === "excluded" && (connector === "open" || connector === "stays open")) continue;
        if (timings[ref] || revisions[ref] || positions.length !== 1 || requested.size !== 1 || !requested.has(ref))
          return "unbound-number";
        qualifier = residual;
      }
      if (group) {
        if (!pinned.length && positive.size === expected.size) return "missing-exception";
        if ([...expected].some((ref) => !alternatives.has(ref))) return "unknown-group";
        if (!isDeepStrictEqual(new Set([...alternatives].filter((ref) => roles[ref] !== "excluded")), requested))
          return "group-set";
      } else if (exclusion) {
        if (requested.size !== 1) return "proposal-set";
      } else if (expected.size && !isDeepStrictEqual(positive, requested)) return "target-set";
      if (positions.length && !commandPrefix(uncovered(0, positions[0]!.start).toLowerCase(), group, exclusion))
        return "unbound-prefix";
      const restrictions: Restrictions = {};
      for (const ref of requested) {
        const timing = timings[ref] ?? qualifier;
        restrictions[ref] = {
          timing: timing ? hashId([timing], 64) : null,
          pin: revisions[ref] ? hashId([revisions[ref].toLowerCase()], 64) : null,
        };
      }
      if (group) return { restrictions, source: "instruction" };
      return { restrictions, source: exclusion || implicitPin ? "answer" : "either" };
    },
    index:
      earlier.length && !named.size
        ? `Earlier PR mentions in order (repository, then numbers; not a selection): ${JSON.stringify(earlier)}`
        : "",
  };
}
