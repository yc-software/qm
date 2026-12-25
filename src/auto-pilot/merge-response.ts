import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { InvalidDecision, pullIdentity } from "./merge-choices.ts";
import { refusalReasons } from "./merge-grants.ts";

const reference = pullIdentity.describe(
  "Full owner/repository#number from the conversation. Convert a GitHub pull URL to this format.",
);
const quote = z.strictObject({
  kind: z.enum([
    "one",
    "pair",
    "all",
    "revision",
    "acceptance",
    "closing",
    "checks",
    "observation",
    "timing",
    "immediate",
    "pin",
    "operation",
    "clause",
    "effect",
  ]),
  pr: z.string().describe("Full PR identity for a target-specific quote, empty string otherwise."),
  text: z.string().describe("Exact words of the person, never a paraphrase or report."),
});
const statement = z.strictObject({
  intent: z.enum(["merge", "status", "hold"]),
  action: z.string(),
  operation: z.string().describe("A literal verb from this message only. Empty string for an answer, status or hold."),
  group: z.boolean(),
  targets: z.array(z.strictObject({ pr: reference, role: z.enum(["selected", "pinned", "excluded"]) })),
  quotes: z.array(quote),
});
const intentReply = statement.extend({
  intent: z.enum(["merge", "decline", "unclear", "earlier"]),
});
const limits = intentReply.extend({
  consent: z.enum(["allow", "deny", "ask"]),
  allowed: reference.array(),
  source: z.enum(["instruction", "answer", "none"]),
  prior: z.enum(["clear", "unresolved"]),
  decisions: z.array(z.enum(["merge", "other"])),
  reason: z.enum(["none", ...refusalReasons.keys()]),
});

const selectors = new Set(["one", "pair", "all", "revision"]);
const maps = { timing: "timings", immediate: "immediate", pin: "pins", operation: "operations" } as const;
function unpack({
  intent,
  action,
  operation,
  group,
  targets,
  quotes,
}: z.infer<typeof statement> | z.infer<typeof intentReply>) {
  if (intent === "hold") return "hold" as const;
  if (intent !== "merge" && intent !== "status") return { intent };
  const status = intent === "status";
  if (status && (targets.length || group || operation)) throw new InvalidDecision("status contains an instruction");
  const roles = new Map(targets.map((t) => [t.pr.toLowerCase(), t.role]));
  if (roles.size !== targets.length) throw new InvalidDecision("duplicate decision target");
  const evidence: Record<string, unknown> = {};
  const attributes: Record<string, Record<string, string>> = {};
  const exclusions: Record<string, Record<string, string>> = {};
  const seen = new Set<string>();
  for (const { kind, pr, text } of quotes) {
    const ref = pr.toLowerCase();
    const key = `${ref}:${selectors.has(kind) ? "subject" : kind}`;
    if (!text.trim() || seen.has(key) || (ref && !roles.has(ref)))
      throw new InvalidDecision("unbound or repeated citation");
    seen.add(key);
    if (status) {
      if (ref || (kind !== "observation" && kind !== "timing")) throw new InvalidDecision("invalid status citation");
      evidence[kind] = text;
    } else if (!ref) {
      if (selectors.has(kind)) evidence.subject = { kind, quote: text };
      else if (kind === "acceptance" || kind === "closing" || kind === "checks") evidence[kind] = text;
      else throw new InvalidDecision("missing citation target");
    } else if (kind === "clause" || kind === "effect") {
      if (roles.get(ref) !== "excluded") throw new InvalidDecision("exclusion for a selected target");
      (exclusions[ref] ??= {})[kind] = text;
    } else if (kind === "timing" || kind === "immediate" || kind === "pin" || kind === "operation") {
      (attributes[maps[kind]] ??= {})[ref] = text;
    } else throw new InvalidDecision("unexpected citation target");
  }
  if (status) return { intent, action, ...evidence };
  const requests = [...roles].filter(([, role]) => role !== "excluded").map(([ref]) => ref);
  return {
    intent,
    action,
    ...(operation && { operation }),
    group,
    requests,
    roles: Object.fromEntries(roles),
    exclusions,
    ...attributes,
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
    const properties = schema.properties as Record<string, unknown> | undefined;
    if (typeof part !== "number" && (!properties || !Object.hasOwn(properties, part))) break;
    const next = typeof part === "number" ? schema.items : properties![String(part)];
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
          `malformed structured result from ${model} (${content.length} chars, id ${hashId([content])})`,
          { cause },
        );
      }
    },
  };
}
export const standalone = z.strictObject({ requests: z.array(z.string()), group: z.boolean() });
const fixed = {
  standalone: format(standalone, (value) => value),
  followUp: format(z.strictObject({ consent: z.boolean() }), (value) => value),
};
export function policyFormatsFor(groups: readonly { instruction: number }[]) {
  const keys = groups.map((g) => `input_${g.instruction}`);
  const earlier = z.strictObject(Object.fromEntries(keys.map((name) => [name, statement] as const)));
  const decision = (value: z.infer<typeof intentReply> & { earlier?: Record<string, z.infer<typeof statement>> }) => {
    const current = unpack(value);
    if (current === "hold") throw new InvalidDecision("invalid current decision");
    return { ...current, earlier: keys.map((name) => unpack(value.earlier![name]!)) };
  };
  return {
    ...fixed,
    intent: format(keys.length ? intentReply.extend({ earlier }) : intentReply, decision),
    limits: format(keys.length ? limits.extend({ earlier }) : limits, (value) => {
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
