import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";
import { timeEvidence } from "./merge-time.ts";
import {
  contains,
  digits,
  labels,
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
const citation = z.string().nonempty();
const citations = z.record(pullIdentity, citation).optional();
const exclusionProof = z.strictObject({ clause: citation, effect: citation });
export const claims = z.object({
  roles: z.record(pullIdentity, z.enum(["selected", "pinned", "excluded"])).optional(),
  timings: citations,
  immediate: citations,
  pins: citations,
  exclusions: z.record(pullIdentity, exclusionProof).optional(),
  action: z.string().optional(),
  operation: z.string().optional(),
  acceptance: z.string().optional(),
  closing: z.string().optional(),
  group: z.boolean().optional(),
});
export type Restrictions = Record<string, { timing: string | null; pin: string | null }>;
type RevisionEvidence = { ref: string; disclosure?: string };

export function annotations(input: Record<string, unknown>, selected: ReadonlySet<string>, reply: string) {
  const result = claims.safeParse(input);
  if (!result.success) throw new InvalidDecision(`invalid ${String(result.error.issues[0]?.path[0] ?? "evidence")}`);
  const parsed = result.data;
  const read = (field: "roles" | "timings" | "immediate" | "pins", valid: (ref: string, value: string) => boolean) => {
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
  let action = quote(parsed.action);
  if (parsed.action && action && [...action].some(digits)) {
    const { mentions, text, amounts, pins } = numericChoice(parsed.action);
    const [target, other] = mentions;
    if (
      !target ||
      other ||
      target.compound ||
      amounts.length ||
      pins.size ||
      text.length !== parsed.action.length ||
      reportLabel(text.slice(target.end))
    )
      throw new InvalidDecision("invalid action target");
    const { alias, token } = target;
    const ref = pullLink(token)?.ref ?? token;
    const matches = [...selected].filter((id) => (alias ? id.endsWith(alias) : id === ref));
    if (matches.length !== 1) throw new InvalidDecision("action target outside the selection");
    const prefix = labels(text.slice(0, target.start));
    if (prefix.at(-1) === "pr") prefix.pop();
    action = prefix.join(" ");
    if (!action) throw new InvalidDecision("missing cited action");
  }
  if (operation && action?.split(" ").at(-1) !== operation) throw new InvalidDecision("invalid operation evidence");
  return {
    roles,
    timings,
    immediate,
    pins,
    group: parsed.group === true,
    ...(action && { action }),
    ...(operation && { operation }),
    ...(Object.keys(exclusions).length && { exclusions }),
    ...(acceptance && { acceptance }),
    ...(closing && { closing }),
  };
}

type Claims = ReturnType<typeof annotations>;
export function unboundReportNumber(text: string, ref?: string) {
  if (![...text].some(digits)) return false;
  if (!ref) return true;
  const number = ref.split("#")[1]!;
  return ![ref, number, `#${number}`, `pr${number}`, `pr#${number}`, `pr ${number}`, `pr #${number}`].includes(
    text.trim().toLowerCase(),
  );
}

const standardAction = new Set(["land", "ship", "merge"]);
const collective = new Set(["both", "all", "them", "these", "those", "prs"]);
const immediatePhrases = new Set(["now", "immediately", "right now"]);
const negative = new Set([
  "not",
  "no",
  "never",
  "unless",
  "until",
  "before",
  "without",
  "except",
  "hold",
  "wait",
  "stop",
  "cancel",
  "withdraw",
  "revoke",
  "pause",
  "delay",
]);
const condition = new Set(["if", "when", "once", "after", "within", "tomorrow", "today"]);
const reservation = (s: string) => negative.has(s) || s.endsWith("n't") || s.endsWith("n’t");
const restricted = (s: string) => reservation(s) || condition.has(s) || [...s].some(digits);

function independentExclusion(text: string, clause: Span, target: Span, effect: Span) {
  if (
    !contains(clause, target) ||
    !contains(clause, effect) ||
    !(target.end <= effect.start || effect.end <= target.start)
  )
    return false;
  const cite = labels(text.slice(effect.start, effect.end));
  const [first, last] = target.start < effect.start ? [target, effect] : [effect, target];
  const uncovered = labels(
    [text.slice(clause.start, first.start), text.slice(first.end, last.start), text.slice(last.end, clause.end)].join(
      " ",
    ),
  );
  if (uncovered[0] === "but" || uncovered[0] === "and") uncovered.shift();
  if (uncovered.at(-1) === "pr") uncovered.pop();
  const obligation = (word: string) =>
    condition.has(word) || ["pending", "review", "signoff", "approval", "await", "or"].includes(word);
  if (!cite.length || [...cite, ...uncovered].some(obligation)) return false;
  if (effect.end <= target.start) {
    if (uncovered.length) return false;
    const verb = cite.pop()!;
    if (!cite.length) return ["hold", "skip", "exclude", "omit", "defer"].includes(verb);
    const denial = cite.pop()!;
    return (
      !restricted(verb) &&
      (denial === "not" || denial === "never" || denial.endsWith("n't") || denial.endsWith("n’t")) &&
      (cite.length === 0 || cite.join(" ") === "do")
    );
  }
  return (
    !cite.some((word) => restricted(word) || standardAction.has(word)) &&
    uncovered.length > 0 &&
    !uncovered.some((word) => restricted(word) || standardAction.has(word))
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

function hostRequirement(terms: string[]) {
  const [when, ...rest] = terms;
  if (!when || !["when", "if", "once", "after"].includes(when)) return false;
  if (rest[0] === "all" && rest[1] === "checks") rest.shift();
  if (rest[0] === "checks" || rest[0] === "ci") {
    rest.shift();
    if (["are", "is"].includes(rest.at(0) ?? "")) rest.shift();
    if (rest.length === 1 && ["pass", "passes"].includes(rest[0]!)) return true;
  }
  return rest.length === 1 && ["green", "passing"].includes(rest[0]!);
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
    if (now && !immediatePhrases.has(now.toLowerCase())) return "invalid-immediate";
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
  if (
    prefix.some((word) => collective.has(word) || restricted(word)) ||
    !prefix.some((word) => standardAction.has(word))
  )
    return;
  return ref;
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
type Observation = { observed: number; timing?: string };
function statusObservation(text: string, parsed: ReturnType<typeof numericChoice>, evidence?: Observation) {
  const observedEnd = evidence?.observed;
  const { pins, mentions, amounts, parts } = parsed;
  if (pins.size || amounts.length || mentions.some((m) => m.compound)) return false;
  const relations = parts.filter((p) => p.segment === "before" || p.segment === "after");
  const relation = relations[0];
  if (relation) {
    if (relations.length !== 1 || observedEnd === undefined || mentions.some((m) => m.end >= observedEnd)) return false;
    const timing = evidence?.timing;
    if (!timing || Array.from(sentences.segment(text)).length !== 1 || !timing.startsWith(relation.segment + " "))
      return false;
    if (relation.index >= observedEnd) {
      if (reportLabel(text.slice(observedEnd)) !== timing) return false;
    } else if (
      relation.index !== 0 ||
      !reportLabel(text).startsWith(timing + " ") ||
      labels(text.slice(observedEnd)).length
    )
      return false;
  }
  return !parts.some(({ segment, index }) => {
    if (index === relation?.index) return false;
    if (standardAction.has(segment))
      return (index === 0 && !!mentions.length) || (observedEnd !== undefined && index >= observedEnd);
    return reservation(segment) || (condition.has(segment) && segment !== "today" && segment !== "when");
  });
}

function selection(reply: string, index: ReturnType<typeof reportIndex>, revision?: RevisionEvidence, repo?: string) {
  const { alternatives, aliases } = index;
  const offered = new Set(index.offered),
    named = new Set<string>();
  const parsed = numericChoice(reply);
  const { text, mentions, pins, parts, amounts } = parsed;
  const single = directiveReference(reply, parsed);
  const qualified = parts.some((p) => p.segment === "report");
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
    explicit,
    identifier: explicit && (single?.alias ?? explicit),
    statusCompatible: (evidence?: Observation) => statusObservation(text, parsed, evidence),
    displayRequired: !mentions.length && parts.some((p) => p.segment === "the" || p.segment === "report"),
    comparable({ operation, roles, ...facts }: Claims) {
      const optionalRole =
        !facts.group &&
        mentions.length <= 1 &&
        Object.keys(roles).length === 1 &&
        Object.values(roles)[0] === "selected";
      const verb = operation ?? facts.action?.split(" ").at(-1);
      return {
        ...facts,
        roles: optionalRole ? {} : roles,
        ...(verb && (operation || standardAction.has(verb)) && { operation: verb }),
      };
    },
    resolve(requested: ReadonlySet<string>, facts: Claims, presentation?: Presentation | ReadPresentation) {
      if (text.length !== reply.length) return "ambiguous-offset";
      const { roles, timings, pins: revisions, exclusions, group, action, operation, closing, acceptance } = facts;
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
        if (!isDeepStrictEqual(new Set([...alternatives].filter((ref) => roles[ref] !== "excluded")), requested))
          return "group-set";
      } else if (exclusion) {
        if (requested.size !== 1) return "proposal-set";
      } else
        for (const [i, p] of positions.entries()) {
          if (roles[p.ref] !== "excluded") continue;
          const proof = exclusions?.[p.ref];
          const clause = proof && find(proof.clause, positions[i - 1]?.end, positions[i + 1]?.start);
          const effect = clause && find(proof.effect, clause.start, clause.end);
          if (!clause || !effect || !independentExclusion(text, clause, p, effect)) return "unbound-exclusion";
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
      const first = positions[0];
      let explicitSubject = !!first;
      const intro = remaining(0, first?.start ?? end);
      const lead = labels(intro);
      const witness = action?.split(" ") ?? [];
      const active = operation ?? witness.at(-1);
      const verb = active && (!!operation || standardAction.has(active));
      if (witness.some(restricted) || witness.some((s, i) => lead[i] !== s)) return "unbound-action";
      if (witness.length) lead.splice(0, witness.length);
      else if (standardAction.has(lead[0] ?? "")) lead.shift();
      const tail = (gap: string, listed: boolean, repeated = false) => {
        const terms = labels(gap);
        if (listed && terms.at(-1) === "pr") terms.pop();
        if (listed && standardAction.has(terms.at(-1) ?? "")) terms.pop();
        if (listed && terms.at(-1) === "and") terms.pop();
        if (repeated && terms.join(" ") === "starting with") return true;
        if (terms.at(-1) === "please") terms.pop();
        if (pins.size && terms.at(-1) === "at") terms.pop();
        if (terms.at(-1) === "only") terms.pop();
        if (terms.at(-1) === "now") terms.pop();
        if (!terms.length || hostRequirement(terms)) return true;
        if (requested.size !== 1 || positions.length > 1 || pins.size || Object.keys(timings).length) return false;
        const quote = terms.join(" ");
        const when = timeEvidence(quote);
        if (!when || when.hour !== undefined) return false;
        const at = text.lastIndexOf(quote, end);
        if (at < 0) return false;
        restrictions[requested.values().next().value!]!.timing = reply.slice(at, at + quote.length);
        return true;
      };
      if (first) {
        if (lead.at(-1) === "pr") lead.pop();
        if (group) {
          if (!["except", "but"].includes(lead.pop() ?? "") || !["all", "both"].includes(lead.pop() ?? ""))
            return "group-set";
        } else if (exclusion) {
          if (!action || lead.pop() !== "not") return "unbound-action";
        }
        if (lead.at(-1) === "only" || lead.at(-1) === "just") lead.pop();
        if (lead.length && candidates[0]?.bare) return "unaccounted-number";
        if (lead.length || (action && !verb && !exclusion)) return "unbound-action";
        const seen = new Set<string>();
        for (const [i, p] of positions.entries()) {
          seen.add(p.ref);
          const next = positions[i + 1];
          if (!tail(remaining(p.end, next?.start ?? end), !!next, !!next && seen.has(next.ref)))
            return "unbound-qualifier";
        }
      } else {
        if (group) return "group-set";
        const limit = lead.findIndex((s) => condition.has(s));
        if (limit >= 0 && !tail(lead.splice(limit).join(" "), false)) return "timing-binding";
        if (lead.at(-1) === "please") lead.pop();
        if (lead.at(-1) === "now") lead.pop();
        if (pins.size && lead.at(-1) === "at") lead.pop();
        if (lead.at(-1) === "only") lead.pop();
        const subject = lead.join(" ");
        const plural = lead.some((s) => collective.has(s)) || witness.some((s) => collective.has(s));
        if (["the revision", "the reviewed update", "the reviewed revision", "the update"].includes(subject)) {
          if (!revision || !requested.has(revision.ref) || requested.size !== 1 || (revision.disclosure && !acceptance))
            return "report-target";
        } else if (
          [
            "",
            "it",
            "the pr",
            "that one",
            "the one",
            "them",
            "these",
            "those",
            "both",
            "all",
            "all prs",
            "both prs",
            "green prs",
            "all green prs",
          ].includes(subject)
        ) {
          if (!plural && requested.size !== 1) return "group-set";
          if (lead.includes("both") && requested.size !== 2) return "group-set";
          if ((lead.includes("all") || lead.includes("both")) && !isDeepStrictEqual(offered, requested))
            return "group-set";
        } else {
          const read = typeof presentation === "function" ? presentation : () => presentation;
          if (!matchesDisplay(subject, requested, read))
            return Object.keys(timings).length ? "timing-binding" : "report-target";
          explicitSubject = true;
        }
      }
      if (amounts.length && Object.values(restrictions).every((r) => !r.timing)) return "timing-binding";
      if (group || (operation && !standardAction.has(operation)))
        return { restrictions, source: "instruction", explicitSubject } as const;
      const agreement = exclusion || (!first && requested.size === 1 && ((!verb && action) || pins.size > 0));
      return { restrictions, source: agreement ? "answer" : "either", explicitSubject } as const;
    },
  };
}

export function indexChoices(
  reply: string,
  reports: ReadonlyMap<number, Iterable<string>>,
  latest: number,
  requireExplicit = false,
  revision?: RevisionEvidence,
) {
  const index = reportIndex(reports, latest);
  const current = selection(reply, index, revision);
  return {
    ...current,
    earlier: (text: string, repo: string) => selection(text, index, undefined, repo),
    resolve(...args: Parameters<typeof current.resolve>) {
      if (requireExplicit && (!current.explicit || args[0].size !== 1 || !args[0].has(current.explicit)))
        return "target-set" as const;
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
