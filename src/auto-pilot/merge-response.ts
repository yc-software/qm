import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { InvalidDecision, pullIdentity } from "./merge-choices.ts";
import { refusalReasons } from "./merge-grants.ts";
import { judgeLabel } from "./merge-diagnostics.ts";

const reference = pullIdentity.describe("Full owner/repo#number, not a URL or a bare number.");
const literal = z.string().describe("Exact words from this personal message, never a report or paraphrase.");
const term = z.strictObject({
  kind: z.enum(["timing", "immediate", "pin", "otherVerb", "clause", "effect"]),
  text: literal,
});
const target = z.strictObject({
  pr: reference,
  role: z.enum(["selected", "pinned", "excluded"]),
  terms: z.array(term).describe("Restrictions on this PR only. Empty for a plain selection."),
});
const phrase = z.strictObject({
  kind: z.enum(["one", "pair", "all", "revision", "acceptance", "checks", "closing"]),
  text: literal,
});
const order = z.strictObject({
  action: literal,
  verb: z.string().describe("The literal operative verb. Empty string for an answer without a verb."),
  group: z.boolean(),
  targets: z.array(target),
  phrases: z.array(phrase).describe("Shared qualifications or an unnamed subject. Empty for plain numbered orders."),
});
const intent = order.extend({ intent: z.enum(["merge", "decline", "unclear", "earlier"]) });
const limits = intent.extend({
  consent: z.enum(["allow", "deny", "ask"]),
  allowed: z.array(reference),
  source: z.enum(["instruction", "answer", "none"]),
  prior: z.enum(["clear", "unresolved"]),
  decisions: z.array(z.enum(["merge", "other"])),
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
      if (kind === "clause" || kind === "effect") {
        if (role !== "excluded") throw new InvalidDecision("exclusion for a selected target");
        (exclusions[ref] ??= {})[kind] = text;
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

const earlierInput = z.strictObject({
  kind: z.enum(["inquiry", "order", "hold"]),
  inquiry: z.string().describe("Complete verbatim inquiry, including any time phrase. Empty otherwise."),
  timing: z.string().describe("Retrospective before/after phrase in this inquiry only. Empty otherwise."),
});
export const standalone = z.strictObject({ requests: z.array(z.string()), group: z.boolean() });
const fixed = {
  standalone: format(standalone, (value) => value),
  followUp: format(z.strictObject({ consent: z.boolean() }), (value) => value),
};
export function policyFormatsFor(groups: readonly { instruction: number }[]) {
  const keys = groups.map((g) => `input_${g.instruction}`);
  const earlier = z.strictObject(Object.fromEntries(keys.map((key) => [key, earlierInput] as const)));
  const earlierOrders = order.extend({ input: z.enum(keys) }).array();
  const history = { earlier, earlierOrders };
  const decision = (
    value: z.infer<typeof order> & {
      earlier?: Record<string, z.infer<typeof earlierInput>>;
      earlierOrders?: z.infer<typeof earlierOrders>;
    },
  ) => {
    const orders = new Map(value.earlierOrders?.map((entry) => [entry.input, entry]));
    if (orders.size !== (value.earlierOrders?.length ?? 0)) throw new InvalidDecision("repeated earlier order");
    const readings = keys.map((key) => {
      const { kind, inquiry, timing } = value.earlier![key]!;
      if (kind === "inquiry")
        return { intent: "status", action: inquiry, ...(timing && { observation: inquiry, timing }) };
      if (kind === "hold") return "hold";
      const prior = orders.get(key);
      if (!prior || inquiry || timing) throw new InvalidDecision("incomplete earlier order");
      orders.delete(key);
      return selection(prior);
    });
    if (orders.size) throw new InvalidDecision("unmatched earlier order");
    return { ...selection(value), earlier: readings };
  };
  return {
    ...fixed,
    intent: format(keys.length ? intent.extend(history) : intent, (value) =>
      value.intent === "merge" ? decision(value) : { intent: value.intent },
    ),
    limits: format(keys.length ? limits.extend(history) : limits, (value) => {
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
      return { ...decision(value), consent: true, allowed, source, prior, decisions };
    }),
  };
}
