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
  statusQuestions,
  type indexChoices,
  type Restrictions,
} from "./merge-choices.ts";
import { numericChoice, reportLabel, type ReadPresentation } from "./merge-references.ts";

export const earlierClaim = z.union([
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
    if (!entry.success) throw new InvalidDecision(`invalid earlier instruction ${i + 1}`);
    const { data } = entry;
    if (data === "hold") return data;
    if (data === "status") {
      if (!statusQuestions(text)) throw new InvalidDecision(`missing observation evidence for instruction ${i + 1}`);
      return data;
    }
    if (data.intent === "status") {
      const full = reportLabel(data.action);
      if (!full || !text.includes(data.action) || reportLabel(text) !== full)
        throw new InvalidDecision(`incomplete status evidence for instruction ${i + 1}`);
      if (!data.timing && !data.observation) return "status" as const;
      const { observation, timing } = data;
      if (
        !observation ||
        !timing ||
        !data.action.includes(observation) ||
        !data.action.includes(timing) ||
        text.indexOf(timing) !== text.lastIndexOf(timing)
      )
        throw new InvalidDecision(`unverified observation for instruction ${i + 1}`);
      const [before, after] = text.split(timing);
      const event = reportLabel(before!) ? before! : after!;
      if (
        !reportLabel(event) ||
        (reportLabel(before!) && reportLabel(after!)) ||
        ![full, reportLabel(event)].includes(reportLabel(observation))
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
  for (const [i, { instruction, at, choice }] of originals.entries()) {
    const entry = entries[i]!;
    if (entry === "hold") return `the readers identified a hold in earlier instruction ${instruction}`;
    if (entry === "status" || entry.observed !== undefined) {
      if (!choice.statusCompatible(entry === "status" ? undefined : entry))
        return `the status classification conflicts with a restriction in earlier instruction ${instruction}`;
      continue;
    }
    const targets = new Set(entry.requests);
    if (Object.values(entry.evidence.roles).includes("excluded"))
      return `earlier instruction ${instruction} has unresolved scope`;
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
