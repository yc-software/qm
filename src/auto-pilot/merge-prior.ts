import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { swallow } from "../util/errors.ts";
import {
  annotations,
  claims,
  InvalidDecision,
  identities,
  requestedPulls,
  restricted,
  comparableEvidence,
  type indexChoices,
  type Restrictions,
} from "./merge-choices.ts";
import { digits, labels, numericChoice, reportLabel, words, type ReadPresentation } from "./merge-references.ts";

const questions = new Set(
  "what which where how who why when did does has have had is was are were can could any".split(" "),
);
const topics = new Set(
  "status update updates progress result results ci tests checks build builds conflicts pr prs review reviews ready green passing passed pass failed fail finish finished happened".split(
    " ",
  ),
);
const contextWords = new Set(
  "a an the of for on me you it this that these those many minutes take go current latest today yet please to".split(
    " ",
  ),
);
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

function observation(text: string) {
  const { text: normalized, pins, mentions, amounts, dates, parts } = numericChoice(text);
  if (
    normalized.length !== text.length ||
    pins.size ||
    amounts.length ||
    mentions.some((m) => m.compound) ||
    dates.some((d) => d.text !== "today")
  )
    return false;
  const temporal = parts.filter((p) => p.segment === "before" || p.segment === "after");
  if (temporal.length > 1) return false;
  const offset = temporal[0]?.index;
  if (offset !== undefined) {
    const comma = text.indexOf(",");
    if (offset === 0 && comma < 0) return false;
    const time = offset === 0 ? text.slice(0, comma) : text.slice(offset);
    const event = offset === 0 ? text.slice(comma + 1) : text.slice(0, offset);
    const anchors = labels(time)
      .slice(1)
      .filter((w) => w !== "the");
    if (
      anchors.length !== 1 ||
      !anchors[0] ||
      restricted(anchors[0]) ||
      mentions.some((m) => (offset === 0 ? m.start < comma : m.end >= offset))
    )
      return false;
    const past = labels(event);
    if (!past.includes("did") && !past.includes("happened")) return false;
    text = event;
  }
  let recognized = false;
  for (const { segment } of sentences.segment(text)) {
    const terms: string[] = [];
    for (const { segment: term, isWordLike, index } of words.segment(segment.trimEnd().toLowerCase())) {
      if (isWordLike) terms.push(term);
      else if (term.trim() && term !== "#" && index + term.length < segment.trimEnd().length) return false;
    }
    const [first] = terms;
    if (!first) return false;
    const asking = segment.trimEnd().endsWith("?") || questions.has(first);
    const lookup = first === "check" || first === "show" || first === "status";
    if (!asking && !lookup) return false;
    let subject = false;
    let past = false;
    for (const [i, word] of terms.entries()) {
      if (word === "did") past = true;
      if (digits(word) || topics.has(word)) {
        subject ||= lookup || topics.has(word);
        continue;
      }
      if (questions.has(word) || contextWords.has(word) || word === "check" || word === "show") continue;
      if (word === "and" && digits(terms[i - 1] ?? "") && digits(terms[i + 1] ?? "")) continue;
      if (word !== "merge") return false;
      const noun = terms[i + 1] === "status" || terms[i + 1] === "checks";
      const readiness = terms[i - 1] === "to" && terms[i - 2] === "ready";
      if (!noun && !past && !readiness) return false;
      subject ||= past;
      past = false;
    }
    if (!subject) return false;
    recognized = true;
  }
  return recognized;
}

const earlierClaim = z.union([
  z.enum(["status", "hold"]),
  z.object({ intent: z.enum(["decline", "hold"]) }),
  z.strictObject({
    intent: z.literal("status"),
    action: z.string().nonempty(),
    observation: z.string().nonempty().optional(),
    timing: z.string().nonempty().optional(),
  }),
  claims.extend({ intent: z.literal("merge"), requests: identities }).strict(),
]);

export type Earlier = {
  instruction: number;
  at: number;
  choice: ReturnType<ReturnType<typeof indexChoices>["earlier"]>;
};

export function earlierReadings(entries: unknown, originals: readonly { text: string }[]) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length !== originals.length)
    throw new InvalidDecision("invalid earlier instruction count");
  return originals.map(({ text }, i) => {
    const entry = earlierClaim.safeParse(entries[i]);
    if (!entry.success)
      throw new InvalidDecision(`invalid earlier instruction ${i + 1}: ${entry.error.issues[0]!.code}`, {
        cause: entry.error,
      });
    const { data } = entry;
    if (data === "hold") return data;
    if (data === "status") return observation(text) ? data : ("hold" as const);
    if (data.intent === "status") {
      const full = reportLabel(data.action);
      if (!full || !text.includes(data.action) || reportLabel(text) !== full)
        throw new InvalidDecision(`incomplete status evidence for instruction ${i + 1}`);
      if (!observation(text)) return "hold" as const;
      if (!data.timing && !data.observation) return "status" as const;
      const { observation: quote, timing } = data;
      if (
        !quote ||
        !timing ||
        !data.action.includes(quote) ||
        !["before", "after"].includes(labels(timing)[0] ?? "") ||
        !data.action.includes(timing) ||
        text.indexOf(timing) !== text.lastIndexOf(timing)
      )
        throw new InvalidDecision(`unverified observation for instruction ${i + 1}`);
      const [before, after] = text.split(timing);
      const event = reportLabel(before!) ? before! : after!;
      if (
        !reportLabel(event) ||
        (reportLabel(before!) && reportLabel(after!)) ||
        ![full, reportLabel(event)].includes(reportLabel(quote))
      )
        throw new InvalidDecision(`incomplete observation for instruction ${i + 1}`);
      return { observed: event.trim(), timing };
    }
    if (!("requests" in data)) return "hold" as const;
    const targets = requestedPulls(data.requests);
    if (!targets) throw new InvalidDecision(`invalid earlier selection for instruction ${i + 1}`);
    const evidence = comparableEvidence(annotations(data, targets, text), numericChoice(text).mentions.length);
    return { requests: [...targets].sort(), evidence };
  });
}

export type PriorReadings = ReturnType<typeof earlierReadings>;

export function priorRestrictions(
  originals: Earlier[],
  entries: PriorReadings,
  proposal: string | undefined,
  presentation: ReadPresentation | undefined,
) {
  if (entries.length !== originals.length) return "an earlier question or instruction was not classified";
  const prior: { instruction: number; at: number; restrictions: Restrictions }[] = [];
  for (const [i, { instruction, at }] of originals.entries()) {
    const entry = entries[i]!;
    if (entry === "hold") return `the readers identified a hold in earlier instruction ${instruction}`;
    if (entry === "status" || entry.observed !== undefined) continue;
    const targets = new Set(entry.requests);
    if (Object.values(entry.evidence.roles).includes("excluded"))
      return `earlier instruction ${instruction} has unresolved scope`;
    const choice = originals[i]!.choice;
    const binding = choice.resolve(targets, entry.evidence, presentation);
    if (typeof binding === "string") {
      swallow(`auto-pilot: earlier instruction ${instruction}`, binding);
      return `earlier instruction ${instruction} could not be verified`;
    }
    const subject = binding.source === "answer" && proposal ? new Set([proposal]) : choice.offered;
    if (!binding.explicitSubject && !isDeepStrictEqual(targets, subject))
      return `earlier instruction ${instruction} has unresolved scope`;
    prior.push({ instruction, at, restrictions: binding.restrictions });
  }
  return prior;
}
