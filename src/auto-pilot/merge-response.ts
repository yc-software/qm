import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { InvalidDecision, pullIdentity } from "./merge-choices.ts";
import { refusalReasons } from "./merge-grants.ts";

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
  pr: z.string(),
  text: z.string(),
});
const statement = z.strictObject({
  intent: z.enum(["merge", "status", "hold"]),
  action: z.string(),
  operation: z.string(),
  group: z.boolean(),
  targets: z.array(z.strictObject({ pr: pullIdentity, role: z.enum(["selected", "pinned", "excluded"]) })),
  quotes: z.array(quote),
});
const intentReply = statement.extend({
  intent: z.enum(["merge", "decline", "unclear", "earlier"]),
  earlier: statement.array(),
});
const limits = intentReply.extend({
  consent: z.enum(["allow", "deny", "ask"]),
  allowed: pullIdentity.array(),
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

function decision(value: z.infer<typeof intentReply>) {
  const current = unpack(value);
  if (current === "hold") throw new InvalidDecision("invalid current decision");
  return { ...current, earlier: value.earlier.map(unpack) };
}
export interface PolicyFormat {
  schema: Record<string, unknown>;
  decode(content: string): string;
}
function format<S extends z.ZodObject>(schema: S, convert: (value: z.infer<S>) => unknown): PolicyFormat {
  return {
    schema: z.toJSONSchema(schema, { target: "draft-7" }),
    decode(content) {
      const result = schema.safeParse(JSON.parse(content));
      if (!result.success) {
        const issue = result.error.issues[0];
        throw new InvalidDecision(
          `malformed structured result (${issue?.code}, depth ${issue?.path.length}, ${content.length} chars, id ${hashId([content])})`,
        );
      }
      return JSON.stringify(convert(result.data));
    },
  };
}
export const policyFormats = {
  intent: format(intentReply, decision),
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
    return { ...decision(value), consent: true, allowed, source, prior, decisions };
  }),
  standalone: format(z.strictObject({ requests: z.array(z.string()), group: z.boolean() }), (value) => value),
  followUp: format(z.strictObject({ consent: z.boolean() }), (value) => value),
};
