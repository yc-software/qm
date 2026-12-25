import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { swallow } from "../util/errors.ts";
import {
  annotations,
  claims,
  InvalidDecision,
  identities,
  requestedPulls,
  comparableEvidence,
  type indexChoices,
  type Restrictions,
} from "./merge-choices.ts";
import { digits, numericChoice, words, type ReadPresentation } from "./merge-references.ts";

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const inquiry = new Set(
  "what which where how who why when can could any did does has have had is was are were".split(" "),
);
const lookup = new Set(["check", "show", "status"]);
const reportNouns = new Set([
  "ci",
  "status",
  "news",
  "progress",
  ..."update result test check build conflict pr review failure error".split(" ").flatMap((noun) => [noun, `${noun}s`]),
]);
const report = new Set([
  ...reportNouns,
  ..."ready green passing passed pass failed fail finish finished happened succeed successful".split(" "),
]);
const possessives = new Set(["its", "their", "our", "your", "my"]);
const context = new Set(
  "of for on me you it this that these those many minutes take go current latest today yet please".split(" "),
);
const pastEvents = new Set("breakfast lunch dinner build checks tests".split(" "));

function readOnlyClause(sentence: string) {
  const terms: string[] = [];
  for (const { segment, index, isWordLike } of words.segment(sentence)) {
    if (isWordLike) {
      if (!["a", "an", "the"].includes(segment)) terms.push(segment);
    } else if (
      segment.trim() &&
      segment !== "#" &&
      !(".?!".includes(segment) && index === sentence.length - 1) &&
      !(segment === "," && terms.length === 2 && terms[0] === "before")
    )
      return false;
  }
  const at = terms.findIndex((t) => t === "before" || t === "after");
  if (at >= 0) {
    const anchor = terms[at + 1];
    if (!anchor || !pastEvents.has(anchor) || (at === 0 ? !sentence.includes(",") : at + 2 !== terms.length))
      return false;
    terms.splice(at, 2);
    if (!terms.includes("did") && !terms.includes("happened")) return false;
  }
  const first = terms[0];
  if (!first || !(lookup.has(first) || inquiry.has(first) || sentence.endsWith("?"))) return false;
  const past = terms.indexOf("did");
  let observed = false;
  for (const [i, term] of terms.entries()) {
    const previous = terms[i - 1] ?? "",
      next = terms[i + 1] ?? "";
    if (report.has(term) || digits(term)) {
      observed ||= report.has(term) || lookup.has(first);
      continue;
    }
    if (context.has(term) || inquiry.has(term) || lookup.has(term)) continue;
    if (possessives.has(term) && reportNouns.has(next)) continue;
    if (term === "and" && digits(previous) && digits(next)) continue;
    if ((term === "all" || term === "both") && report.has(next)) continue;
    if (term === "to" && previous === "ready" && next === "merge") continue;
    if (term !== "merge") return false;
    if (next === "status" || next === "checks" || (previous === "to" && terms[i - 2] === "ready")) continue;
    if (past < 0 || past >= i || (!digits(previous) && previous !== "you")) return false;
    observed = true;
  }
  return observed;
}

function observation(text: string, parsed: ReturnType<typeof numericChoice>) {
  const { text: normalized, pins, mentions, amounts, dates } = parsed;
  if (
    !normalized.trim() ||
    normalized.length !== text.length ||
    pins.size ||
    amounts.length ||
    mentions.some((m) => m.compound) ||
    dates.some((d) => d.text !== "today")
  )
    return false;
  for (const { segment } of sentences.segment(normalized)) if (!readOnlyClause(segment.trim())) return false;
  return true;
}

const earlierClaim = z.union([
  z.enum(["status", "hold"]),
  claims.extend({ intent: z.literal("merge"), requests: identities }).strict(),
]);

export type Earlier = {
  instruction: number;
  times: number[];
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
    const parsed = numericChoice(text);
    if (observation(text, parsed)) {
      if (data === "status") return data;
      swallow("auto-pilot: earlier instruction", `conflicting order for read-only input ${i + 1}`);
      return "unverified" as const;
    }
    if (data === "status") return "unverified" as const;
    const targets = requestedPulls(data.requests);
    if (!targets) throw new InvalidDecision(`invalid earlier selection for instruction ${i + 1}`);
    const evidence = comparableEvidence(annotations(data, targets, text), parsed.mentions.length);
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
  for (const [i, { instruction, times }] of originals.entries()) {
    const entry = entries[i]!;
    if (entry === "hold") return `the readers identified a hold in earlier instruction ${instruction}`;
    if (entry === "unverified") return `earlier instruction ${instruction} may contain a restriction`;
    if (entry === "status") continue;
    const targets = new Set(entry.requests);
    if (Object.values(entry.evidence.roles).includes("excluded"))
      return `earlier instruction ${instruction} has unresolved scope`;
    const choice = originals[i]!.choice;
    const binding = choice.resolve(targets, entry.evidence, presentation);
    if (typeof binding === "string") {
      swallow(`auto-pilot: earlier instruction ${instruction}`, binding);
      return `earlier instruction ${instruction} could not be verified`;
    }
    if (binding.source === "answer" && (!proposal || targets.size !== 1 || !targets.has(proposal)))
      return `earlier instruction ${instruction} has no matching proposal`;
    if (binding.source === "instruction" && !binding.explicitSubject && !isDeepStrictEqual(targets, choice.offered))
      return `earlier instruction ${instruction} has unresolved scope`;
    if (!times.length) return `earlier instruction ${instruction} has no receipt time`;
    for (const [offset, at] of times.entries())
      prior.push({ instruction: instruction + offset, at, restrictions: binding.restrictions });
  }
  return prior;
}
