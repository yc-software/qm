import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";
import { timeEvidence } from "./merge-time.ts";
import {
  contains,
  digits,
  labels,
  latestReport,
  matchesDisplay,
  numericChoice,
  pullLink,
  reportIndex,
  reportLabel,
  words,
  type Presentation,
  type ReadPresentation,
  type Span,
} from "./merge-references.ts";

export class InvalidDecision extends Error {}
export const pullIdentity = z.string().refine((id) => isPullKey(`github.com/${id}`));
export const identities = pullIdentity.array().nonempty();
export function requestedPulls(requests: unknown) {
  const validated = identities.safeParse(requests);
  if (!validated.success) return;
  const targets = new Set(validated.data.map((ref) => ref.toLowerCase()));
  if (targets.size === validated.data.length) return targets;
}
const citation = z.string().nonempty();
const citations = z.record(pullIdentity, citation).optional();
const exclusionProof = z.strictObject({ clause: citation, effect: citation });
export const claims = z.object({
  roles: z.record(pullIdentity, z.enum(["selected", "pinned", "excluded"])).optional(),
  timings: citations,
  immediate: citations,
  pins: citations,
  exclusions: z.record(pullIdentity, exclusionProof).optional(),
  action: citation.optional(),
  operation: citation.optional(),
  operations: citations,
  subject: z.strictObject({ quote: citation, kind: z.enum(["one", "pair", "all", "revision"]) }).optional(),
  checks: citation.optional(),
  acceptance: citation.optional(),
  closing: citation.optional(),
  group: z.boolean().optional(),
});
export type Restrictions = Record<string, { timing: string | null; pin: string | null }>;
type RevisionEvidence = { ref: string; disclosure?: string };

export function annotations(
  input: Record<string, unknown>,
  selected: ReadonlySet<string>,
  reply: string,
  reportedCheck?: (quote: string, refs: ReadonlySet<string>) => boolean,
) {
  const result = claims.safeParse(input);
  if (!result.success) throw new InvalidDecision(`invalid ${String(result.error.issues[0]?.path[0] ?? "evidence")}`);
  const parsed = result.data;
  const read = (
    field: "roles" | "timings" | "immediate" | "pins" | "operations",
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
  const operations = read(
    "operations",
    (ref, s) => literal(ref, s) && labels(s).length === 1 && !restricted(reportLabel(s)),
  );
  const timings = read("timings", literal);
  const immediate = read("immediate", (ref, quote) => !timings[ref] && literal(ref, quote));
  const pins = read("pins", (ref, quote) => roles[ref] === "pinned" && literal(ref, quote));
  const exclusions: Record<string, z.infer<typeof exclusionProof>> = {};
  for (const [key, entry] of Object.entries(parsed.exclusions ?? {})) {
    const ref = key.toLowerCase();
    if (
      roles[ref] !== "excluded" ||
      Object.hasOwn(exclusions, ref) ||
      !reply.includes(entry.clause) ||
      !entry.clause.includes(entry.effect)
    )
      throw new InvalidDecision("invalid exclusion evidence");
    exclusions[ref] = entry;
  }
  const quote = (value?: string) => {
    if (value === undefined) return;
    const label = reportLabel(value);
    if (!label || !reply.includes(value)) throw new InvalidDecision("invalid action evidence");
    return label;
  };
  const operation = quote(parsed.operation),
    acceptance = quote(parsed.acceptance),
    closing = quote(parsed.closing);
  let checks = parsed.checks;
  if (checks) {
    if (!hostChecks(checks)) throw new InvalidDecision("unverified check requirement");
    if (!reply.includes(checks)) {
      if (labels(checks).some((term) => condition.has(term)) || !reportedCheck?.(checks, selected))
        throw new InvalidDecision("unverified check observation");
      checks = undefined;
    }
  }
  const citedPhrase = (raw: string | undefined) => {
    const normalized = quote(raw);
    if (!raw || !normalized || ![...normalized].some(digits)) return { words: normalized };
    const { mentions, text, amounts, pins } = numericChoice(raw);
    const [target, other] = mentions;
    if (
      !target ||
      other ||
      target.compound ||
      amounts.length ||
      pins.size ||
      text.length !== raw.length ||
      reportLabel(text.slice(target.end))
    )
      throw new InvalidDecision("invalid action target");
    const { alias, token } = target;
    const ref = pullLink(token)?.ref ?? token;
    const matches = [...selected].filter((id) => (alias ? id.endsWith(alias) : id === ref));
    if (matches.length !== 1) throw new InvalidDecision("action target outside the selection");
    const prefix = labels(text.slice(0, target.start));
    if (prefix.at(-1) === "pr") prefix.pop();
    return { words: prefix.join(" "), ref: matches[0]! };
  };
  const { words: action } = citedPhrase(parsed.action);
  if (parsed.action && !action) throw new InvalidDecision("missing cited action");
  const descriptor = citedPhrase(parsed.subject?.quote);
  if (
    descriptor.ref &&
    (parsed.subject?.kind !== "one" ||
      selected.size !== 1 ||
      (descriptor.words && !` ${action ?? ""}`.endsWith(` ${descriptor.words}`)))
  )
    throw new InvalidDecision("inconsistent subject");
  const subject =
    parsed.subject && !descriptor.ref && descriptor.words
      ? { kind: parsed.subject.kind, quote: descriptor.words }
      : undefined;
  if (operation && action?.split(" ").at(-1) !== operation) throw new InvalidDecision("invalid operation evidence");
  return {
    roles,
    timings,
    immediate,
    pins,
    group: parsed.group === true,
    ...(action && { action }),
    ...(operation && { operation }),
    ...(Object.keys(operations).length && { operations }),
    ...(subject && { subject }),
    ...(checks && { checks }),
    ...(Object.keys(exclusions).length && { exclusions }),
    ...(acceptance && { acceptance }),
    ...(closing && { closing }),
  };
}

type Claims = ReturnType<typeof annotations>;
export function comparableEvidence({ roles, ...facts }: Claims, mentions: number) {
  const optionalRole =
    !facts.group && mentions <= 1 && Object.keys(roles).length === 1 && Object.values(roles)[0] === "selected";
  return { ...facts, roles: optionalRole ? {} : roles };
}
export function unboundReportNumber(text: string, ref?: string) {
  if (![...text].some(digits)) return false;
  if (!ref) return true;
  const number = ref.split("#")[1]!;
  return ![ref, number, `#${number}`, `pr${number}`, `pr#${number}`, `pr ${number}`, `pr #${number}`].includes(
    text.trim().toLowerCase(),
  );
}

const holds = new Set([
  "not",
  "except",
  "hold",
  "wait",
  "stop",
  "cancel",
  "withdraw",
  "revoke",
  "pause",
  "delay",
  "defer",
  "postpone",
  "skip",
  "exclude",
  "omit",
]);
const negative = new Set([...holds, "no", "never", "unless", "until", "before", "without"]);
const condition = new Set([
  "if",
  "when",
  "once",
  "after",
  "within",
  "tomorrow",
  "today",
  "before",
  "until",
  "unless",
  "without",
  "pending",
  "review",
  "signoff",
  "approval",
  "await",
  "or",
]);
const reservation = (s: string) => negative.has(s) || s.endsWith("n't") || s.endsWith("n’t");
const restricted = (s: string) => reservation(s) || condition.has(s) || [...s].some(digits);

const unchanged = new Set(["open", "unmerged", "untouched", "alone", "out", "aside", "as is"]);
function independentExclusion(text: string, clause: Span, target: Span, effect: Span, operation?: string) {
  if (
    !contains(clause, target) ||
    !contains(clause, effect) ||
    !(target.end <= effect.start || effect.end <= target.start)
  )
    return false;
  const [first, last] = target.start < effect.start ? [target, effect] : [effect, target];
  if (reportLabel(text.slice(last.end, clause.end))) return false;
  const lead = labels(text.slice(clause.start, first.start));
  const gap = labels(text.slice(first.end, last.start));
  const subject = first === target ? lead : gap;
  if (subject.at(-1) === "pr") subject.pop();
  let start = 0;
  while (connectors.has(lead[start] ?? "") || lead[start] === "kindly") start++;
  const preface = ["go", "ahead", "and"];
  if (preface.every((word, i) => lead[start + i] === word)) start += preface.length;
  const verb = lead.slice(start).join(" ");
  const predicate = reportLabel(text.slice(effect.start, effect.end));
  if (first === effect && !verb && !gap.length) {
    if (holds.has(predicate)) return true;
    const negated = predicate.split(" ");
    const action = negated.pop();
    return (
      ["do not", "don't", "don’t", "never", "not"].includes(negated.join(" ")) &&
      ["merge", "integrate", "land", "ship", operation].includes(action)
    );
  }
  const link = gap.join(" ");
  if (verb === "put" && first === target) return ["on hold", "aside"].includes([...gap, predicate].join(" "));
  if (!unchanged.has(predicate)) return false;
  return (
    (!link && ["keep", "leave"].includes(verb)) || (!verb && first === target && ["stays", "remains"].includes(link))
  );
}

function acceptsChange(quote: string, disclosure: string) {
  const change = quote.split(" "),
    recorded = labels(disclosure);
  if (!["with", "including"].includes(change.shift() ?? "") || change.some(restricted)) return false;
  if (recorded[0] === "adds") recorded.shift();
  for (const phrase of [change, recorded]) if (["a", "an", "the"].includes(phrase[0] ?? "")) phrase.shift();
  return change.length > 0 && isDeepStrictEqual(change, recorded);
}

const connectors = new Set(["and", "but", "please", "pr"]);
const checkTerms = new Set(["if", "when", "once", "after", "all", "checks", "ci", "are", "is"]);
function hostChecks(quote: string) {
  const words = labels(quote);
  const [result, unknown] = words.filter((word) => !checkTerms.has(word));
  return (
    !!result &&
    !unknown &&
    ["green", "passing", "pass", "passes"].includes(result) &&
    (result === "green" || words.includes("ci") || words.includes("checks"))
  );
}

function citationsFor(reply: string) {
  const boundaries = new Set(Array.from(words.segment(reply), ({ index }) => index)).add(reply.length);
  const find = (quote: string, start = 0, end = reply.length) => {
    const at = reply.indexOf(quote, start),
      stop = at + quote.length;
    if (at < 0 || stop > end || reply.lastIndexOf(quote, end - quote.length) !== at) return;
    if (boundaries.has(at) && boundaries.has(stop)) return { start: at, end: stop };
  };
  const covered: Span[] = [];
  const add = (piece: Span) => {
    if (covered.some((s) => s.start < piece.end && piece.start < s.end)) return false;
    covered.push(piece);
    return true;
  };
  function remaining(start: number, end: number) {
    let from = start,
      unclaimed = "";
    for (const piece of covered.filter((p) => contains({ start, end }, p)).sort((a, b) => a.start - b.start)) {
      unclaimed += reply.slice(from, piece.start) + " ";
      from = piece.end;
    }
    return (unclaimed + reply.slice(from, end)).trim();
  }
  return { find, add, remaining };
}

type Position = Span & { ref: string };
function schedules(
  selected: ReadonlySet<string>,
  positions: Position[],
  facts: Claims,
  citations: ReturnType<typeof citationsFor>,
) {
  const { timings, immediate, pins, roles } = facts;
  const { find, add } = citations;
  const times = Object.keys(timings).length > 0;
  const quotes = new Set([...selected].map((ref) => (times ? timings : immediate)[ref]));
  const shared =
    quotes.size === 1 && (!times || positions.every((p) => selected.has(p.ref)))
      ? quotes.values().next().value
      : undefined;
  const common = shared && find(shared);
  if (common) {
    const first = positions[0],
      last = positions.at(-1);
    if ((first && last && common.start < last.end && common.end > first.start) || !add(common)) return "timing-binding";
  }
  const bind = (ref: string, quote: string) => {
    for (const [i, p] of positions.entries())
      if (p.ref === ref) {
        const span = find(quote, p.end, positions[i + 1]?.start);
        if (span) return span;
      }
    return;
  };
  const restrictions: Restrictions = {};
  for (const ref of selected) {
    const timing = timings[ref],
      now = immediate[ref],
      pin = pins[ref];
    if (now && !["now", "immediately", "right now"].includes(reportLabel(now))) return "invalid-immediate";
    if (!common && (timing || now || times)) {
      const quote = timing ?? now;
      const span = quote && bind(ref, quote);
      if (!span || !add(span)) return "timing-binding";
    }
    if (roles[ref] === "pinned") {
      if (!pin) return "pin-binding";
      const span = positions.length ? bind(ref, pin) : selected.size === 1 && find(pin);
      if (!span || !add(span)) return "pin-binding";
    }
    restrictions[ref] = { timing: timing ?? null, pin: pin?.toLowerCase() ?? null };
  }
  return restrictions;
}

export function directiveReference(reply: string, parsed = numericChoice(reply)) {
  const { mentions, parts } = parsed;
  const ref = mentions[0];
  if (mentions.length !== 1 || !ref || ref.compound) return;
  const prefix = parts.filter((p) => p.index < ref.start).map((p) => p.segment);
  if (!prefix.length || prefix.some(restricted) || inquiry.has(prefix[0]!)) return;
  return ref;
}

const inquiry = new Set(["what", "which", "where", "how", "who", "why", "when"]);
const observational = new Set([
  "did",
  "does",
  "has",
  "have",
  "had",
  "is",
  "was",
  "are",
  "were",
  "check",
  "show",
  "status",
]);
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
export function statusQuestions(text: string) {
  const parts = Array.from(sentences.segment(text));
  return parts.length > 0 && parts.every(({ segment }) => segment.trimEnd().endsWith("?"));
}
type Observation = { observed: string; timing: string };
const interrogative = (word?: string) => !!word && (inquiry.has(word) || observational.has(word));
function* clauses(text: string) {
  for (const { segment } of sentences.segment(text.toLowerCase())) {
    const parts = Array.from(words.segment(segment)).filter((p) => p.segment.trim() && p.segment !== "#");
    let terms: string[] = [];
    for (const [i, { segment: word, isWordLike }] of parts.entries()) {
      if (word === "and" && digits(terms.at(-1) ?? "") && digits(parts[i + 1]?.segment ?? "")) continue;
      if (isWordLike && word !== "and" && word !== "but" && word !== "then") terms.push(word);
      else if (terms.length) {
        yield { terms, question: word === "?" };
        terms = [];
      }
    }
    if (terms.length) yield { terms, question: false };
  }
}
function observationClauses(text: string, numbered: boolean) {
  let observed = false;
  for (const { terms, question } of clauses(text)) {
    const [first, second] = terms;
    const addressed = second === "you" && interrogative(terms.slice(2).find((w) => !connectors.has(w)));
    const topic = first === "any" || (!numbered && terms.at(-1) === "status");
    if (!interrogative(first) && !(question && (addressed || topic))) return false;
    observed = true;
  }
  return observed;
}
function statusObservation(parsed: ReturnType<typeof numericChoice>, evidence?: Observation) {
  const { text, pins, mentions, amounts, parts, dates } = parsed;
  if (pins.size || amounts.length || mentions.some((m) => m.compound) || dates.some((d) => d.text !== "today"))
    return false;
  const time = evidence?.timing.toLowerCase();
  if (!observationClauses(evidence?.observed ?? text, mentions.length > 0)) return false;
  if (time && evidence) {
    const event = evidence.observed.toLowerCase(),
      end = text.indexOf(event) + event.length;
    const [when, additional] = clauses(time);
    if (!when || additional || when.terms.length < 2 || !["before", "after"].includes(when.terms[0]!)) return false;
    const start = text.indexOf(event);
    if (start < 0 || mentions.some((target) => target.start < start || target.end >= end)) return false;
    const last = mentions.at(-1);
    if (last && !reportLabel(text.slice(last.end, end))) return false;
  }
  return !parts.some(({ segment, index }) => {
    if (time && index === text.indexOf(time)) return false;
    return reservation(segment) || (condition.has(segment) && !["today", "when", "review"].includes(segment));
  });
}

function selection(reply: string, index: ReturnType<typeof reportIndex>, revision?: RevisionEvidence, repo?: string) {
  const { alternatives, aliases } = index;
  const offered = new Set(index.offered),
    named = new Set<string>();
  const parsed = numericChoice(reply);
  const { text, mentions, pins, parts, amounts } = parsed;
  const single = directiveReference(reply, parsed);
  const report = parts.findIndex((p) => p.segment === "report");
  const qualified = report >= 0;
  let compare = qualified;
  const candidates = mentions.map((m) => {
    const key = m.compound ? `#${m.token.split(":")[0]}` : (m.alias ?? m.token);
    const qualifiedRef = repo && m.alias ? `${repo}${m.alias}` : (pullLink(m.token)?.ref ?? m.token);
    const matches = aliases.get(key) ?? new Set(isPullKey(`github.com/${qualifiedRef}`) ? [qualifiedRef] : []);
    for (const ref of matches) {
      if (m.compound || (m.alias && !(single && matches.size === 1))) compare ||= !offered.has(ref) || matches.size > 1;
      else {
        named.add(ref);
        if (!repo) offered.add(ref);
      }
    }
    return { ...m, matches };
  });
  const explicit = single && named.size === 1 ? named.values().next().value : undefined;
  return {
    offered,
    named,
    compare,
    qualified,
    latestOnly: latestReport(parts[report - 1]?.segment),
    explicit,
    identifier: explicit && (single?.alias ?? explicit),
    statusCompatible: (evidence?: Observation) => statusObservation(parsed, evidence),
    displayRequired: !mentions.length && (qualified || parts.some((p) => p.segment === "the")),
    comparable: (facts: Claims) => comparableEvidence(facts, mentions.length),
    resolve(requested: ReadonlySet<string>, facts: Claims, presentation?: Presentation | ReadPresentation) {
      if (text.length !== reply.length) return "ambiguous-offset";
      const {
        roles,
        timings,
        pins: revisions,
        exclusions,
        group,
        action,
        operation,
        closing,
        acceptance,
        subject,
        checks,
      } = facts;
      const read = typeof presentation === "function" ? presentation : () => presentation;
      const citations = citationsFor(reply);
      const { find, remaining } = citations;
      const positions: Position[] = [];
      const expected = new Set<string>();
      let incidental = false;
      for (const m of candidates) {
        const { start, end, bare, compound, matches } = m;
        const scheduled =
          bare &&
          Object.values(timings).some((quote) => {
            const at = reply.lastIndexOf(quote, start);
            return at >= 0 && at + quote.length >= end && quote.length > end - start && quote.trim() !== reply.trim();
          });
        if (scheduled) {
          incidental ||= !!matches.size;
          continue;
        }
        if (compound || (bare && !matches.size)) return "unaccounted-number";
        if (matches.size !== 1) return "ambiguous-identifier";
        const ref = matches.values().next().value!;
        if (bare && expected.has(ref)) return "unbound-number";
        positions.push({ ref, start, end });
        expected.add(ref);
      }
      if (!expected.size && incidental && !isDeepStrictEqual(requested, alternatives)) return "unbound-timing";
      const positive = new Set([...expected].filter((ref) => roles[ref] !== "excluded"));
      const exclusion = expected.size > 0 && !positive.size;
      if (!group && positive.size && !isDeepStrictEqual(positive, requested)) return "target-set";
      if (expected.size > 1 && [...expected].some((ref) => !roles[ref])) return "missing-role";
      if (Object.keys(roles).some((ref) => !expected.has(ref) && !requested.has(ref))) return "unknown-role";
      if (!isDeepStrictEqual(pins, new Set(Object.values(revisions).map((pin) => pin.toLowerCase())))) return "pin-set";
      if (group) {
        if (!pins.size && positive.size === expected.size) return "missing-exception";
        if ([...expected].some((ref) => !alternatives.has(ref))) return "unknown-group";
        const whole = new Set([...requested, ...expected]);
        if (qualified) {
          if (subject?.kind !== "all" || !matchesDisplay(subject.quote, whole, read)) return "group-set";
        } else if (!isDeepStrictEqual(whole, alternatives)) return "group-set";
      } else if (exclusion) {
        if (requested.size !== 1) return "proposal-set";
      } else
        for (const [i, p] of positions.entries()) {
          if (roles[p.ref] !== "excluded") continue;
          const proof = exclusions?.[p.ref];
          const clause = proof && find(proof.clause, positions[i - 1]?.end, positions[i + 1]?.start);
          const effect = clause && find(proof.effect, clause.start, clause.end);
          if (!i || !clause || !effect || !independentExclusion(text, clause, p, effect, operation))
            return "unbound-exclusion";
          positions[i] = { ref: p.ref, ...clause };
        }
      const restrictions = schedules(requested, positions, facts, citations);
      if (typeof restrictions === "string") return restrictions;
      let end = text.length;
      if (closing) {
        const start = parts.at(-closing.split(" ").length)?.index;
        if (
          !start ||
          !["thanks", "thank you"].includes(closing) ||
          reportLabel(text.slice(start)) !== closing ||
          start <= (positions.at(-1)?.end ?? 0)
        )
          return "unbound-qualifier";
        end = start;
      }
      if (acceptance) {
        if (
          !revision?.disclosure ||
          requested.size !== 1 ||
          !requested.has(revision.ref) ||
          !acceptsChange(acceptance, revision.disclosure)
        )
          return "report-target";
        const start = parts.filter((p) => p.index < end).at(-acceptance.split(" ").length)?.index;
        if (!start || reportLabel(text.slice(start, end)) !== acceptance || start <= (positions.at(-1)?.end ?? 0))
          return "report-target";
        end = start;
      }
      if (checks) {
        const span = find(checks, 0, end);
        if (
          !span ||
          !hostChecks(checks) ||
          positions.some((p) => span.start < p.end && span.end > p.start) ||
          !citations.add(span)
        )
          return "unbound-qualifier";
      }
      const first = positions[0];
      let explicitSubject = !!first;
      const witness = action?.split(" ") ?? [];
      const lead = labels(remaining(0, first?.start ?? end));
      if (witness.some(restricted) || witness.some((s, i) => lead[i] !== s)) return "unbound-action";
      lead.splice(0, witness.length);
      if (!operation && (group || requested.size !== 1 || (action && first && !exclusion))) return "unbound-action";
      const predicates = new Map(Object.entries(facts.operations ?? {}));
      if (predicates.size && (!first || !operation)) return "unbound-action";
      const timed = Object.keys(timings).length > 0;
      const duration = (terms: string[]) => {
        if (timed || requested.size !== 1 || positions.length > 1 || pins.size) return false;
        const quote = terms.join(" "),
          when = timeEvidence(quote),
          at = text.lastIndexOf(quote, end);
        if (!when || when.hour !== undefined || at < 0) return false;
        restrictions[requested.values().next().value!]!.timing = reply.slice(at, at + quote.length);
        return true;
      };
      const neutral = (w: string) => w === "please" || w === "only" || w === "now" || (!!pins.size && w === "at");
      if (first) {
        if (subject && !group) return "unbound-action";
        if (lead.at(-1) === "pr") lead.pop();
        if (group) {
          if (!["except", "but"].includes(lead.pop() ?? "")) return "group-set";
          const scope = lead.splice(0).join(" ");
          if (subject && scope !== subject.quote) return "group-set";
          if (!qualified && !["all", "both"].includes(scope)) return "group-set";
        } else if (exclusion && (!action || operation || lead.pop() !== "not")) return "unbound-action";
        if (lead.some((w) => w !== "just" && !neutral(w)))
          return candidates[0]?.bare ? "unaccounted-number" : "unbound-action";
        const seen = new Set<string>();
        for (const [i, p] of positions.entries()) {
          seen.add(p.ref);
          const next = positions[i + 1];
          const gap = labels(remaining(p.end, next?.start ?? end));
          if (next && roles[next.ref] === "excluded" && !group) {
            if (gap.some((w) => !connectors.has(w))) return "unbound-exclusion";
            continue;
          }
          const rest = gap.filter((w) => !neutral(w) && !(next && (connectors.has(w) || w === operation)));
          if (next && predicates.has(next.ref)) {
            if (rest.join(" ") !== reportLabel(predicates.get(next.ref)!)) return "unbound-action";
            predicates.delete(next.ref);
            continue;
          }
          if (rest.length && !(next && seen.has(next.ref) && rest.join(" ") === "starting with") && !duration(rest))
            return "unbound-qualifier";
        }
      } else {
        if (group) return "group-set";
        const limit = lead.findIndex((w) => condition.has(w));
        if (limit >= 0 && !duration(lead.splice(limit))) return "timing-binding";
        const words = lead.filter((w) => !neutral(w));
        const phrase = words.join(" ");
        if (subject) {
          if (subject.quote !== phrase && (phrase || !action?.split(" ").includes(subject.quote)))
            return "report-target";
          if (subject.quote.split(" ").some(restricted)) return "unbound-qualifier";
          if (subject.kind === "revision") {
            if (
              !revision ||
              !requested.has(revision.ref) ||
              requested.size !== 1 ||
              (revision.disclosure && !acceptance)
            )
              return "report-target";
          } else if (subject.kind === "one") {
            if (requested.size !== 1 || (operation && offered.size > 1)) return "group-set";
          } else {
            const mentioned = new Set([...requested].filter((ref) => alternatives.has(ref)));
            if (
              !offered.size ||
              !isDeepStrictEqual(mentioned, offered) ||
              (subject.kind === "pair" && (requested.size !== 2 || mentioned.size !== 2))
            )
              return "group-set";
          }
        } else if (phrase) {
          if (!matchesDisplay(phrase, requested, read)) return timed ? "timing-binding" : "report-target";
          explicitSubject = true;
        } else if (requested.size !== 1 || (operation && offered.size > 1)) return "group-set";
      }
      if (predicates.size) return "unbound-action";
      if (amounts.length && Object.values(restrictions).every((r) => !r.timing)) return "timing-binding";
      if (operation && !first && pins.size) return "unbound-action";
      return { restrictions, source: operation ? "instruction" : "answer", explicitSubject } as const;
    },
  };
}

export function indexChoices(
  reply: string,
  reports: ReadonlyMap<number, Iterable<string>>,
  latest: number,
  revision?: RevisionEvidence,
) {
  const index = reportIndex(reports, latest);
  const current = selection(reply, index, revision);
  return {
    ...current,
    earlier: (text: string, repo: string) => selection(text, index, undefined, repo),
    resolve(...args: Parameters<typeof current.resolve>) {
      const binding = current.resolve(...args);
      if (typeof binding !== "string")
        for (const limit of Object.values(binding.restrictions)) {
          if (limit.timing) limit.timing = hashId([limit.timing], 64);
          if (limit.pin) limit.pin = hashId([limit.pin], 64);
        }
      return binding;
    },
  };
}
