import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { swallow } from "../util/errors.ts";
import {
  annotations,
  claims,
  InvalidDecision,
  pullIdentity,
  type indexChoices,
  type Restrictions,
} from "./merge-choices.ts";
import { reportLabel, type ReadPresentation } from "./merge-references.ts";

export const earlierClaim = z.union([
  z.enum(["status", "hold"]),
  z.strictObject({
    intent: z.literal("status"),
    action: z.string().nonempty(),
    observation: z.string().nonempty().optional(),
    timing: z.string().nonempty().optional(),
  }),
  claims.extend({ intent: z.literal("merge"), requests: pullIdentity.array().nonempty() }).strict(),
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
    if (typeof data === "string") return data;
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
        ![`${observation} ${timing}`, `${timing} ${observation}`].some((order) => reportLabel(order) === full)
      )
        throw new InvalidDecision(`incomplete observation for instruction ${i + 1}`);
      return { observed: observation, timing };
    }
    const targets = new Set(data.requests.map((id) => id.toLowerCase()));
    if (targets.size !== data.requests.length)
      throw new InvalidDecision(`duplicate earlier target for instruction ${i + 1}`);
    const evidence = annotations(data, targets, text);
    if (
      targets.size === 1 &&
      !evidence.group &&
      Object.keys(evidence.roles).length === 1 &&
      Object.values(evidence.roles)[0] === "selected"
    )
      evidence.roles = {};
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
