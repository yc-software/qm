import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { claimKinds, InvalidDecision, pullIdentity } from "./merge-choices.ts";
import { refusalReasons } from "./merge-grants.ts";
import { judgeLabel } from "./merge-diagnostics.ts";

const reference = pullIdentity.describe("Full owner/repo#number, not a URL or a bare number.");
const literal = z.string().describe("Exact words from this personal message, never a report or paraphrase.");
const term = z.strictObject({
  kind: z.enum(["timing", "immediate", "pin", "otherVerb", "clause", ...claimKinds.polarity.options]),
  text: literal,
});
const target = z.strictObject({
  pr: reference,
  role: claimKinds.role,
  terms: z.array(term).describe("Restrictions on this PR only. Empty for a plain selection."),
});
const phrase = z.strictObject({
  kind: z.enum([...claimKinds.subject.options, "acceptance", "checks", "closing"]),
  text: literal,
});
const order = z.strictObject({
  action: literal,
  verb: z.string().describe("The literal operative verb. Empty string for an answer without a verb."),
  group: z.boolean(),
  targets: z.array(target),
  phrases: z.array(phrase).describe("Shared qualifications or an unnamed subject. Empty for plain numbered orders."),
});
export const verdictKinds = {
  intent: z.enum(["merge", "decline", "unclear", "earlier"]),
  source: z.enum(["instruction", "answer"]),
  prior: z.enum(["clear", "unresolved"]),
  decisions: z.array(z.enum(["merge", "other"])),
};
const intent = order.extend({ intent: verdictKinds.intent });
const limits = intent.extend({
  consent: z.enum(["allow", "deny", "ask"]),
  allowed: z.array(reference),
  source: z.enum([...verdictKinds.source.options, "none"]),
  prior: verdictKinds.prior,
  decisions: verdictKinds.decisions,
  reason: z.enum(["none", ...refusalReasons.keys()]),
});

const attributes = { timing: "timings", immediate: "immediate", pin: "pins", otherVerb: "operations" } as const;
function selection({ action, verb, group, targets, phrases }: z.infer<typeof order>) {
  const roles = new Map<string, string>();
  const requests: string[] = [];
  const exclusions: Record<string, Record<string, string>> = {};
  const restrictions: Record<string, Record<string, string>> = {};
  for (const { pr, role, terms } of targets) {
    const ref = pr.toLowerCase();
    if (roles.has(ref)) throw new InvalidDecision("duplicate decision target");
    roles.set(ref, role);
    if (role !== "excluded") requests.push(ref);
    const seen = new Set<string>();
    for (const { kind, text } of terms) {
      if (!text.trim() || seen.has(kind)) throw new InvalidDecision("empty or repeated target term");
      seen.add(kind);
      if (kind === "clause" || kind === "prohibit" || kind === "preserve") {
        if (role !== "excluded") throw new InvalidDecision("exclusion for a selected target");
        const proof: Record<string, string> = (exclusions[ref] ??= {});
        if (kind === "clause") proof.clause = text;
        else {
          if (proof.polarity) throw new InvalidDecision("conflicting exclusion polarity");
          proof.polarity = kind;
          proof.effect = text;
        }
      } else {
        if (role === "excluded") throw new InvalidDecision("restriction on an excluded target");
        (restrictions[attributes[kind]] ??= {})[ref] = text;
      }
    }
  }
  const evidence: Record<string, unknown> = {};
  for (const { kind, text } of phrases) {
    const shared = kind === "acceptance" || kind === "checks" || kind === "closing";
    const field = shared ? kind : "subject";
    if (!text.trim() || Object.hasOwn(evidence, field)) throw new InvalidDecision("empty or repeated phrase");
    evidence[field] = shared ? text : { kind, quote: text };
  }
  return {
    intent: "merge",
    action,
    ...(verb && { operation: verb }),
    group,
    requests,
    roles: Object.fromEntries(roles),
    exclusions,
    ...restrictions,
    ...evidence,
  };
}

export interface PolicyFormat {
  schema: Record<string, unknown>;
  decode(content: string, model: string): string;
}

function fieldPath(schema: Record<string, unknown>, path: PropertyKey[]) {
  const fields = [];
  for (const part of path) {
    const fieldsByName = schema.properties as Record<string, unknown> | undefined;
    if (typeof part !== "number" && (!fieldsByName || !Object.hasOwn(fieldsByName, part))) break;
    const next = typeof part === "number" ? schema.items : fieldsByName![String(part)];
    if (!next || typeof next !== "object") break;
    fields.push(String(part));
    schema = next as Record<string, unknown>;
  }
  return fields.join(".") || "root";
}

function format<S extends z.ZodObject>(schema: S, convert: (value: z.infer<S>) => unknown): PolicyFormat {
  const shape = z.toJSONSchema(schema, { target: "draft-7" });
  return {
    schema: shape,
    decode(content, model) {
      try {
        const result = schema.safeParse(JSON.parse(content));
        if (!result.success) {
          const issue = result.error.issues[0]!;
          throw new InvalidDecision(`${issue.code} at ${fieldPath(shape, issue.path)}`, { cause: result.error });
        }
        return JSON.stringify(convert(result.data));
      } catch (cause) {
        throw new InvalidDecision(
          `malformed structured result from ${judgeLabel(model)} (${content.length} chars, id ${hashId([content])})`,
          {
            cause,
          },
        );
      }
    },
  };
}

export const policyFormats = {
  followUp: format(z.strictObject({ consent: z.boolean() }), (value) => value),
  intent: format(intent, (value) => (value.intent === "merge" ? selection(value) : { intent: value.intent })),
  limits: format(limits, (value) => {
    const { consent, source, prior, allowed, decisions, reason } = value;
    if (consent !== "allow")
      return { consent: consent === "ask" && value.intent !== "decline" ? "ask" : false, reason };
    if (
      reason !== "none" ||
      value.intent !== "merge" ||
      source === "none" ||
      (source === "instruction" && decisions.length)
    )
      throw new InvalidDecision("contradictory policy permission");
    return { ...selection(value), consent: true, allowed, source, prior, decisions };
  }),
};
