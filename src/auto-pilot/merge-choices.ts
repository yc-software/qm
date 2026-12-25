import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";

const words = new Intl.Segmenter("en", { granularity: "word" });
const elapsedSeconds = new Map([
  ["second", 1],
  ["minute", 60],
  ["hour", 3600],
  ["day", 86400],
  ["week", 604800],
]);
const units = new Set([...elapsedSeconds.keys(), "month", "year"].flatMap((unit) => [unit, `${unit}s`]));

const meridiems = ["am", "pm", "a.m", "p.m"];
const decimal = (value: string) => !!value && [...value].every((c) => "0123456789".includes(c));
const mergeVerb = (word?: string) => word === "merge" || word === "land" || word === "ship";
const choiceWords = (text: string) =>
  Array.from(words.segment(text.replaceAll(",", " ").replaceAll("\u202f", " ").replaceAll("\u00a0", " ")));

export const calendarDay = (phrase: string) => phrase === "today" || phrase === "tomorrow";

const elapsedRelation = (word?: string) => word === "within" || word === "after";
const one = (amount?: string) => amount === "a" || amount === "an";

export function durationBound(phrase: string) {
  const [relation, amount, unit, extra] = phrase.split(" ");
  if (extra !== undefined || !unit || !elapsedRelation(relation)) return;
  const seconds = elapsedSeconds.get(unit.endsWith("s") ? unit.slice(0, -1) : unit);
  const count = one(amount) ? 1 : Number(decimal(amount ?? "") && amount);
  if (!seconds || !count || !Number.isSafeInteger(count * seconds * 1000)) return;
  return { relation, ms: count * seconds * 1000 };
}

type Span = { start: number; end: number };
const contains = (outer: Span, inner: Span) => outer.start <= inner.start && inner.end <= outer.end;

function numericChoice(text: string, aliases: ReadonlyMap<string, Set<string>>) {
  const tokens = choiceWords(text);
  const mentions = [];
  const timeSpans: Span[] = [];
  const pins = new Set<string>();
  let start: number | undefined;
  let consumed = 0;
  let scanned = -1;
  for (const [i, { segment, index, isWordLike }] of tokens.entries()) {
    if (index < consumed) continue;
    if (!segment.trim() || ";()[]<>".includes(segment)) start = undefined;
    if (start === undefined && (isWordLike || segment === "#")) {
      start = index;
      for (let j = i; j > scanned && j < tokens.length; j++) {
        scanned = j;
        const part = tokens[j]!;
        if (!part.isWordLike && !"-._:/#".includes(part.segment)) break;
        if (!part.isWordLike || !decimal(part.segment)) continue;
        if (text[part.index - 1] !== "#" && !text.endsWith("/pull/", part.index)) continue;
        if (aliases.has(text.slice(index, part.index + part.segment.length))) consumed = part.index;
        break;
      }
      if (index < consumed) continue;
    }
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
    const unit = tokens[i + 2];
    if ((decimal(segment) || one(segment)) && !tokens[i + 1]?.segment.trim() && unit && units.has(unit.segment)) {
      timeSpans.push({ start: index, end: unit.index + unit.segment.length });
      if (start === index && decimal(segment)) continue;
    }
    if (calendarDay(segment) || elapsedRelation(segment)) timeSpans.push({ start: index, end: index + segment.length });
    const digits = segment.startsWith("pr") ? segment.slice(2) : segment;
    const bare = start === index && decimal(segment.charAt(0));
    if (!bare && !decimal(digits)) continue;
    let end = index + segment.length;
    if (text[end] === "/" || text[end] === "#") continue;
    if (bare) {
      let j = i;
      while (tokens[j + 1]?.segment === ":" && decimal(tokens[j + 2]?.segment.charAt(0) ?? "")) j += 2;
      if (!tokens[j + 1]?.segment.trim() && meridiems.includes(tokens[j + 2]?.segment ?? "")) j += 2;
      end = tokens[j]!.index + tokens[j]!.segment.length;
    }
    const token = text.slice(start, end);
    consumed = end;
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
    const compound = bare && !decimal(token);
    const key = compound
      ? token.slice(
          0,
          [...token].findIndex((c) => !decimal(c)),
        )
      : token;
    mentions.push({ token: key, bare: bare && (!prefixed || compound), reference: reference && !compound, start, end });
    start = undefined;
  }
  return { mentions, timeSpans, pins, parts: tokens.filter((part) => part.isWordLike) };
}

const passing = (word?: string) => word === "green" || word === "passing";
const conditionWord = (word?: string) => word === "if" || word === "when" || word === "once" || word === "after";
const ordinals = new Map([
  ["first", 0],
  ["second", 1],
  ["third", 2],
  ["last", -1],
]);
const pullNoun = (word?: string) => word === "pr" || word === "prs";
const collective = new Set(["both", "all", "them", "these", "those", "prs"]);

const reservations = new Set(["not", "no", "never", "unless", "until", "before", "without", "except", "hold", "wait"]);
function qualifiedAction(words: string[]) {
  return words.some(
    (word) =>
      reservations.has(word) ||
      word.endsWith("n't") ||
      word.endsWith("n’t") ||
      conditionWord(word) ||
      elapsedRelation(word) ||
      calendarDay(word) ||
      units.has(word) ||
      [...word].some(decimal),
  );
}

function isolatedClause(text: string, clause: Span, target: Span) {
  if (!contains(clause, target)) return false;
  const context = text.slice(clause.start, target.start) + " " + text.slice(target.end, clause.end);
  const predicate = reportLabel(context).split(" ").filter(Boolean);
  const joined = predicate[0] === "but" || predicate[0] === "and";
  if (joined) predicate.shift();
  const separator = text.slice(0, clause.start).trimEnd().at(-1);
  if (!joined && separator && !",;.!?".includes(separator)) return false;
  if (predicate.at(-1) === "pr") predicate.pop();
  return (
    predicate.length > 0 &&
    !qualifiedAction(predicate.filter((word) => word !== "hold")) &&
    !predicate.some(
      (word) => mergeVerb(word) || word === "or" || word === "and" || word === "but" || word === "only",
    ) &&
    !Array.from(context).some((c) => ",;.!?".includes(c))
  );
}

function bindsAction(prefix: string, group: boolean, exclusion: boolean, action?: string) {
  const parts = choiceWords(prefix)
    .filter((part) => part.isWordLike)
    .map((part) => part.segment);
  if (parts.at(-1) === "pr") parts.pop();
  if (group) {
    const [collective, except] = parts.splice(-2);
    if ((collective !== "all" && collective !== "both") || (except !== "except" && except !== "but")) return false;
  } else if (exclusion) {
    if (parts.pop() !== "not") return false;
    return !!action && parts.join(" ") === action && !qualifiedAction(parts);
  }
  if (parts.at(-1) === "only" || parts.at(-1) === "just") parts.pop();
  if (!parts.length) return !action;
  if (!mergeVerb(parts.at(-1)) || qualifiedAction(parts)) return false;
  return action ? parts.join(" ") === action : parts.length === 1;
}

type RevisionEvidence = { ref: string; disclosure?: string };

function disclosedObject(words: string[]) {
  return one(words[0]) || words[0] === "the" ? words.slice(1) : words;
}

function acceptsChange(phrase: string, disclosure: string) {
  const change = phrase.split(" ");
  const recorded = reportLabel(disclosure).split(" ");
  const subject = disclosedObject(recorded[0] === "adds" ? recorded.slice(1) : recorded);
  return (
    (change[0] === "with" || change[0] === "including") &&
    !qualifiedAction(change) &&
    subject.length > 0 &&
    isDeepStrictEqual(disclosedObject(change.slice(1)), subject)
  );
}

function implicitSubject(
  parts: Intl.SegmentData[],
  evidence?: RevisionEvidence,
):
  | (Span & {
      report?: number;
      item?: number;
      filtered?: true;
      count?: number;
      description?: string;
      revision?: string;
    })
  | undefined {
  const verb = parts.findIndex((part) => mergeVerb(part.segment));
  const object = parts.slice(verb + 1).map((part) => part.segment);
  const article = object[0] === "the" ? 1 : 0;
  const rank = ordinals.get(object[article] ?? "");
  const start = verb < 0 ? 0 : parts[verb]!.index + parts[verb]!.segment.length;
  const noun = object.findIndex(
    (word) => pullNoun(word) || word === "one" || conditionWord(word) || elapsedRelation(word),
  );
  const singular = object[noun] === "pr" || object[noun] === "one";
  const addressed = singular || pullNoun(object[noun]);
  const item = addressed && noun === article + 1 ? rank : undefined;
  const count =
    rank === 0 && object[article + 1] === "two" && (!addressed || (noun === article + 2 && !singular)) ? 2 : undefined;
  if (rank !== undefined && item === undefined && !count) {
    const last = parts[verb + 1 + article]!;
    const end = last.index + last.segment.length;
    if (addressed) return { start, end, filtered: true };
    const tail = unboundQualifier(last.input.slice(end), undefined, false);
    if (!tail || durationBound(tail) || calendarDay(tail)) return { start, end, item: rank };
    return { start, end, filtered: true };
  }
  if (article && !addressed && !count) {
    const revision = article + Number(object[article] === "reviewed");
    if (evidence && (object[revision] === "revision" || object[revision] === "update")) {
      const last = parts[verb + 1 + revision]!;
      if (verb < 0 && evidence.disclosure !== undefined) return { start, end: last.index, filtered: true };
      return { start, end: last.index + last.segment.length, revision: evidence.ref };
    }
    const first = parts[verb + 1 + article];
    const last = parts[verb + (noun < 0 ? object.length : noun)];
    if (!first || !last || first.index > last.index) return;
    const end = last.index + last.segment.length;
    const description = unboundQualifier(first.input.slice(first.index, end), undefined, false);
    if (description) return { start, end, description: reportLabel(description) };
  }
  const description =
    item === undefined && singular && noun > article && !(noun === 1 && object[0] === "that")
      ? object.slice(article, noun).join(" ")
      : undefined;
  if (verb < 0 && item === undefined && !description && !count) {
    return;
  }
  let length = object[0] === "it" || collective.has(object[0] ?? "") ? 1 : 0;
  if (count) length = article + 2 + Number(addressed);
  else if (description || item !== undefined || (noun === article && singular)) length = noun + 1;
  else {
    if (article) {
      if (noun < 0) return;
      length = noun;
    }
    if (passing(object[length]) && pullNoun(object[length + 1])) length++;
    if (pullNoun(object[length])) length++;
  }
  const link = object[length];
  const selector = {
    ...(description && { description }),
    ...(item !== undefined && { item }),
    ...(count && { count }),
  };
  if ((count || (addressed && length === noun + 1)) && (link === "in" || link === "from")) {
    const position = length + (object[length + 1] === "the" ? 2 : 1);
    const report = ordinals.get(object[position] ?? "");
    if (report !== undefined && object[position + 1] === "report") {
      const last = parts[verb + position + 2]!;
      return { start, end: last.index + last.segment.length, report, ...selector };
    }
  }
  const last = parts[verb + length]!;
  return { start, end: last.index + last.segment.length, ...selector };
}

function unboundQualifier(tail: string, pin: string | undefined, listed: boolean) {
  const parts = choiceWords(tail).filter((part) => part.isWordLike);
  if (listed && parts.at(-1)?.segment.toLowerCase() === "pr") parts.pop();
  if (listed && mergeVerb(parts.at(-1)?.segment.toLowerCase())) parts.pop();
  const remaining = parts.filter(({ segment }, i) => {
    const word = segment.toLowerCase();
    if (pin && (word === pin || (word === "at" && parts[i + 1]?.segment.toLowerCase() === pin))) return false;
    if (listed && i === parts.length - 1 && word === "and") return false;
    return word !== "now" && word !== "please" && word !== "only";
  });
  const first = remaining[0],
    last = remaining.at(-1);
  if (!first || !last) return;
  const [condition, ...requirement] = remaining.map(({ segment }) => segment.toLowerCase());
  if (conditionWord(condition)) {
    if (requirement[0] === "all" && requirement[1] === "checks") requirement.shift();
    const [subject, verb, state] = requirement;
    if (requirement.length === 1 && passing(subject)) return;
    if (subject === "ci" || subject === "checks") {
      if (requirement.length === 2 && (verb === "passes" || verb === "pass")) return;
      if (requirement.length === 3 && (verb === "is" || verb === "are") && passing(state)) return;
    }
  }
  return tail.slice(first.index, last.index + last.segment.length);
}

export class InvalidDecision extends Error {}

export const pullIdentity = z.string().refine((id) => isPullKey(`github.com/${id}`));
const citations = z.record(pullIdentity, z.string().nonempty()).optional();
const claims = z.object({
  roles: z.record(pullIdentity, z.enum(["selected", "pinned", "excluded"])).optional(),
  timings: citations,
  immediate: citations,
  pins: citations,
  exclusions: citations,
  action: z.string().optional(),
  acceptance: z.string().optional(),
  closing: z.string().optional(),
  group: z.boolean().optional(),
});
export function annotations(input: Record<string, unknown>, selected: ReadonlySet<string>, reply: string) {
  const result = claims.safeParse(input);
  if (!result.success) throw new InvalidDecision(`invalid ${String(result.error.issues[0]?.path[0] ?? "evidence")}`);
  const parsed = result.data;
  const read = (
    field: "roles" | "timings" | "immediate" | "pins" | "exclusions",
    valid: (ref: string, value: string) => boolean,
  ) => {
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed[field] ?? {})) {
      const ref = key.toLowerCase();
      if (Object.hasOwn(values, ref) || !valid(ref, value)) throw new InvalidDecision(`invalid ${field}`);
      values[ref] = value;
    }
    return values;
  };
  const roles = read("roles", (ref, role) =>
    selected.has(ref) ? role === "selected" || role === "pinned" : role === "excluded",
  );
  const literal = (ref: string, quote: string) => selected.has(ref) && !!quote.trim() && reply.includes(quote);
  const timings = read("timings", literal);
  const immediate = read("immediate", (ref, quote) => !timings[ref] && literal(ref, quote));
  const pins = read("pins", (ref, quote) => roles[ref] === "pinned" && literal(ref, quote));
  const exclusions = read(
    "exclusions",
    (ref, quote) => roles[ref] === "excluded" && !!quote.trim() && reply.includes(quote),
  );
  const quote = (value?: string) => {
    if (value === undefined) return;
    const label = reportLabel(value);
    if (!label || !reply.includes(value)) throw new InvalidDecision("invalid action evidence");
    return label;
  };
  const action = quote(parsed.action),
    acceptance = quote(parsed.acceptance),
    closing = quote(parsed.closing);
  return {
    roles,
    timings,
    immediate,
    pins,
    group: parsed.group === true,
    ...(action && { action }),
    ...(Object.keys(exclusions).length > 0 && { exclusions }),
    ...(acceptance && { acceptance }),
    ...(closing && { closing }),
  };
}

export type Restrictions = Record<string, { timing: string | null; pin: string | null }>;

export function unboundReportNumber(text: string, ref?: string) {
  if (![...text].some(decimal)) return false;
  if (!ref) return true;
  const label = text.trim().toLowerCase();
  const number = ref.split("#")[1]!;
  return ![ref, number, `#${number}`, `pr${number}`, `pr#${number}`, `pr ${number}`, `pr #${number}`].includes(label);
}

export type Presentation = (string | undefined)[][];

export function reportLabel(text: string) {
  return choiceWords(text.toLowerCase())
    .filter((part) => part.isWordLike)
    .map((part) => part.segment)
    .join(" ");
}

export function indexChoices(
  reply: string,
  reports: ReadonlyMap<number, Iterable<string>>,
  latest: number,
  revision?: RevisionEvidence,
) {
  const offered = new Set<string>();
  const named = new Set<string>();
  const alternatives = new Set<string>();
  const aliases = new Map<string, Set<string>>();
  for (const [opening, refs] of reports) {
    for (const ref of refs) {
      const [repo, number] = ref.split("#") as [string, string];
      if (opening >= latest) offered.add(ref);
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
  const { mentions, timeSpans, pins, parts } = numericChoice(text, aliases);
  const implicit = implicitSubject(parts, revision);
  const qualified = parts.some((part, i) => part.segment === "report" && ordinals.has(parts[i - 1]?.segment ?? ""));
  const description = mentions.some(({ bare, reference }) => !bare || reference) ? undefined : implicit?.description;
  const positional =
    qualified || implicit?.item !== undefined || !!implicit?.filtered || !!implicit?.count || !!description;
  let compare = qualified;
  const candidates = mentions.map(({ token, bare, reference, start, end }) => {
    const matches = aliases.get(token) ?? new Set(isPullKey(`github.com/${token}`) ? [token] : []);
    for (const ref of matches) {
      if (bare) compare ||= !offered.has(ref) || matches.size > 1;
      else {
        named.add(ref);
        offered.add(ref);
      }
    }
    return { bare, reference, start, end, matches };
  });
  return {
    offered,
    named,
    compare,
    qualified,
    description,
    positional,
    comparable(evidence: ReturnType<typeof annotations>) {
      if (!positional || mentions.length || evidence.group || Object.keys(evidence.roles).length !== 1) return evidence;
      return Object.values(evidence.roles)[0] === "selected" ? { ...evidence, roles: {} } : evidence;
    },
    resolve(
      requested: ReadonlySet<string>,
      {
        roles,
        timings,
        immediate,
        pins: revisions,
        exclusions,
        group,
        action,
        acceptance,
        closing,
      }: ReturnType<typeof annotations>,
      presentation?: Presentation,
    ) {
      if (text.length !== reply.length) return "ambiguous-offset";
      const boundaries = new Set(Array.from(words.segment(text), ({ index }) => index)).add(text.length);
      const span = (value: string, start = 0, end = text.length) => {
        const quote = value.toLowerCase();
        const clause = text.slice(start, end);
        const at = clause.indexOf(quote);
        if (at < 0 || at !== clause.lastIndexOf(quote)) return;
        const offset = start + at;
        if (boundaries.has(offset) && boundaries.has(offset + quote.length))
          return { start: offset, end: offset + quote.length };
      };
      const quotes = Object.values(timings).map((q) => q.toLowerCase());
      const expected = new Set<string>();
      const numbers: typeof candidates = [];
      const identifiers = candidates.filter((candidate) => {
        const { bare, start, end, matches } = candidate;
        if (!bare) return true;
        const scheduled = quotes.some((quote) => {
          const left = text.lastIndexOf(quote, start);
          return (
            left >= 0 && left + quote.length >= end && quote.trim().length > end - start && quote.trim() !== text.trim()
          );
        });
        if (candidate.reference && matches.size && !scheduled) return true;
        numbers.push(candidate);
        return false;
      });
      const positions: (Span & { ref: string })[] = [];
      for (const { matches, bare, start, end } of identifiers) {
        if (matches.size !== 1) return "ambiguous-identifier";
        const ref = matches.values().next().value!;
        if (bare && expected.has(ref)) return "unbound-number";
        expected.add(ref);
        positions.push({ ref, start, end });
      }
      const positive = new Set([...expected].filter((ref) => roles[ref] !== "excluded"));
      if (!group && positive.size) {
        for (const [i, position] of positions.entries()) {
          if (roles[position.ref] !== "excluded") continue;
          const quote = exclusions?.[position.ref];
          const clause = quote && span(quote, positions[i - 1]?.end, positions[i + 1]?.start);
          if (!clause || !isolatedClause(text, clause, position)) return "unbound-exclusion";
          positions[i] = { ...clause, ref: position.ref };
        }
      }
      if (!expected.size && numbers.some(({ matches }) => matches.size) && !isDeepStrictEqual(requested, alternatives))
        return "unbound-timing";
      const bound = (ref: string, value: string) => {
        for (const [i, position] of positions.entries()) {
          if (position.ref !== ref) continue;
          const match = span(value, position.end, positions[i + 1]?.start);
          if (match) return match;
        }
        return;
      };
      const selected = positions.filter(({ ref }) => requested.has(ref));
      const phrases = new Set([...requested].map((ref) => (quotes.length ? timings : immediate)[ref]));
      const phrase = phrases.values().next().value;
      const common =
        phrase && phrases.size === 1 && (!quotes.length || selected.length === positions.length)
          ? span(phrase)
          : undefined;
      if (common && selected.length && common.start < selected.at(-1)!.end && common.end > selected[0]!.start)
        return "timing-binding";
      const schedule = new Map<string, { kind: "timing" | "immediate"; span: Span }>();
      for (const ref of requested) {
        const quote = timings[ref] ?? immediate[ref];
        if (!quote && !quotes.length) continue;
        const match = common ?? (quote && bound(ref, quote));
        if (!match || reply.slice(match.start, match.end) !== quote) return "timing-binding";
        if (immediate[ref] && !["now", "immediately", "right now"].includes(immediate[ref].toLowerCase()))
          return "invalid-immediate";
        schedule.set(ref, { kind: timings[ref] ? "timing" : "immediate", span: match });
      }
      const windows = [...schedule.values()].filter(({ kind }) => kind === "timing");
      const uncoveredTime = (n: Span) => !windows.some((w) => contains(w.span, n));
      if (numbers.some(uncoveredTime)) return "unaccounted-number";
      if (Object.keys(roles).some((ref) => !expected.has(ref) && !requested.has(ref))) return "unknown-role";
      if (expected.size > 1 && [...expected].some((ref) => !roles[ref])) return "missing-role";
      const exclusion = expected.size > 0 && !positive.size;
      const pinned = Object.keys(roles).filter((ref) => roles[ref] === "pinned");
      if (!isDeepStrictEqual(pins, new Set(Object.values(revisions).map((pin) => pin.toLowerCase())))) return "pin-set";
      const implicitPin = !group && !expected.size && requested.size === 1 && pinned.length === 1;
      const revisionSpans = new Map<string, Span>();
      for (const ref of pinned) {
        const pin = revisions[ref];
        const match = pin && (implicitPin ? span(pin) : bound(ref, pin));
        if (!match || reply.slice(match.start, match.end) !== pin) return "pin-binding";
        revisionSpans.set(ref, match);
      }
      let contentEnd = text.length;
      let subject = positions.length ? undefined : implicit;
      if (closing) {
        if (closing !== "thanks" && closing !== "thank you") return "unbound-qualifier";
        const start = parts.at(-closing.split(" ").length)?.index;
        if (!start || start <= (positions.at(-1)?.end ?? 0) || reportLabel(text.slice(start)) !== closing)
          return "unbound-qualifier";
        contentEnd = start;
        if (!positions.length)
          subject = implicitSubject(
            choiceWords(text.slice(0, start)).filter((p) => p.isWordLike),
            revision,
          );
      }
      if (subject?.revision && (requested.size !== 1 || !requested.has(subject.revision))) return "report-target";
      if (acceptance || (subject?.revision && revision?.disclosure)) {
        const namedEnd = positions.length === 1 ? positions[0]!.end : undefined;
        const end = subject?.revision ? subject.end : namedEnd;
        if (
          end === undefined ||
          !revision?.disclosure ||
          requested.size !== 1 ||
          !requested.has(revision.ref) ||
          !acceptance ||
          reportLabel(text.slice(end, contentEnd)) !== acceptance ||
          !acceptsChange(acceptance, revision.disclosure)
        )
          return "report-target";
        contentEnd = end;
      }
      const uncovered = (start: number, end = contentEnd, evidence?: Span) =>
        evidence && contains({ start, end }, evidence)
          ? reply.slice(start, evidence.start) + " " + reply.slice(evidence.end, end)
          : reply.slice(start, end);
      let qualifier: string | undefined;
      if (positional) {
        if (!subject || subject.filtered || (qualified && subject.report === undefined)) return "unbound-report";
        const order = presentation ?? Array.from(reports.values(), (refs) => [...refs]);
        if (!qualified && order.length !== 1) return "ambiguous-report";
        const refs = order.at(subject.report ?? 0);
        if (subject.count) {
          if (
            requested.size !== subject.count ||
            !presentation ||
            !refs ||
            !isDeepStrictEqual(requested, new Set(refs.slice(0, subject.count)))
          )
            return "report-target";
        } else {
          const matches = description ? presentation && refs?.filter(Boolean) : refs;
          const ref = subject.item === undefined && matches?.length !== 1 ? undefined : matches?.at(subject.item ?? 0);
          if (!ref || requested.size !== 1 || !requested.has(ref)) return "report-target";
        }
      }
      if (!positions.length) {
        if (!positional) {
          const object = subject
            ? parts.filter((p) => p.index >= subject.start && p.index < subject.end).map((p) => p.segment)
            : (action?.split(" ") ?? []);
          if (!object.some((word) => collective.has(word)) && requested.size > 1) return "group-set";
          if (object.includes("both") && requested.size !== 2) return "group-set";
          if ((object.includes("both") || object.includes("all")) && !isDeepStrictEqual(requested, offered))
            return "group-set";
        }
        const pin = implicitPin ? revisions[pinned[0]!]!.toLowerCase() : undefined;
        if (subject) {
          if (!bindsAction(uncovered(0, subject.start, common).toLowerCase(), false, false, action))
            return "unbound-action";
          qualifier = unboundQualifier(uncovered(subject.end, contentEnd, common), pin, false);
        } else {
          const remaining = unboundQualifier(uncovered(0, contentEnd, common), pin, false);
          if (remaining && reportLabel(remaining) !== action) return "unbound-action";
          if (action && qualifiedAction(action.split(" "))) return "unbound-action";
        }
        if (qualifier && (pin || common || requested.size !== 1)) return "timing-binding";
      }
      const seen = new Set<string>();
      for (const [i, { ref, end }] of positions.entries()) {
        seen.add(ref);
        const next = positions[i + 1];
        const residual = unboundQualifier(
          uncovered(end, next?.start, schedule.get(ref)?.span),
          revisions[ref]?.toLowerCase(),
          !!next,
        );
        if (!residual) continue;
        if (next && seen.has(next.ref) && residual.toLowerCase() === "starting with") continue;
        if (timings[ref] || revisions[ref] || positions.length !== 1 || requested.size !== 1 || !requested.has(ref))
          return "unbound-number";
        qualifier = residual;
      }
      if (qualifier && !durationBound(qualifier.toLowerCase()) && !calendarDay(qualifier.toLowerCase()))
        return "unbound-qualifier";
      const fallback = qualifier && span(qualifier);
      for (const time of timeSpans) {
        if (!uncoveredTime(time) || (fallback && contains(fallback, time))) continue;
        if (text.slice(time.start, time.end) === "after" && !unboundQualifier(text.slice(time.start), undefined, false))
          continue;
        return "timing-binding";
      }
      if (group) {
        if (!pinned.length && positive.size === expected.size) return "missing-exception";
        if ([...expected].some((ref) => !alternatives.has(ref))) return "unknown-group";
        if (!isDeepStrictEqual(new Set([...alternatives].filter((ref) => roles[ref] !== "excluded")), requested))
          return "group-set";
      } else if (exclusion) {
        if (requested.size !== 1) return "proposal-set";
      } else if (expected.size && !isDeepStrictEqual(positive, requested)) return "target-set";
      if (
        positions.length &&
        !bindsAction(
          uncovered(0, positions[0]!.start, quotes.length ? common : undefined).toLowerCase(),
          group,
          exclusion,
          action,
        )
      )
        return "unbound-action";
      const restrictions: Restrictions = {};
      for (const ref of requested) {
        const constraint = schedule.get(ref);
        const timing =
          constraint?.kind === "timing" ? reply.slice(constraint.span.start, constraint.span.end) : qualifier;
        const pin = revisionSpans.get(ref);
        restrictions[ref] = {
          timing: timing ? hashId([timing], 64) : null,
          pin: pin ? hashId([text.slice(pin.start, pin.end)], 64) : null,
        };
      }
      if (group) return { restrictions, source: "instruction" };
      const agreement = exclusion || implicitPin || (!positions.length && requested.size === 1 && !subject?.start);
      return { restrictions, source: agreement ? "answer" : "either" };
    },
  };
}
