import { InvalidDecision, pullIdentity, type Restrictions } from "./merge-choices.ts";
import { permissionWindow } from "./merge-time.ts";
import { z } from "zod";
import { swallow } from "../util/errors.ts";
import { hashId } from "../util/crypto.ts";

export const refusalReasons = new Map([
  ["denied", "the person did not authorize this merge"],
  ["condition", "a condition of the request has not been met"],
  ["policy", "the current policy holds this merge"],
  ["scope", "the requested merge or its scope needs clarification"],
  ["disclosure", "the necessary disclosure or its acceptance is missing"],
  ["revision", "the request does not clearly cover this revision"],
]);
export const grantsByPull = z.record(
  pullIdentity,
  z.strictObject({
    from: z.iso.datetime().nullable(),
    until: z.iso.datetime().nullable(),
    pin: z.string().nonempty().nullable(),
    timing: z.string().nonempty().nullish(),
  }),
);
function instant(value: string | null) {
  if (value === null) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new InvalidDecision("invalid UTC instant");
  const utc = new Date(time).toISOString();
  if (value !== utc && value !== utc.replace(".000Z", "Z")) throw new InvalidDecision("invalid UTC instant");
  return time;
}

export type Revisions = Record<string, { base: string; head: string }>;
export interface GrantEvidence {
  instructedAt: number;
  timezone: string | undefined;
  reviewed: Revisions;
  restrictions: Restrictions;
}

function grantLimit(
  head: string | undefined,
  pin: string | null,
  timing: string | null,
  at: number,
  timezone: string | undefined,
  supplied?: { from: number | null; until: number | null },
) {
  if (pin !== null && !head?.startsWith(pin.toLowerCase())) return "revision";
  if (!timing) return null;
  const window = permissionWindow(timing, at, timezone);
  if (!window) return "timing";
  const { from, until } = supplied ?? window;
  if (
    (window.exact && from !== window.from) ||
    (from ?? at) < window.from ||
    (until !== null && until <= (from ?? at)) ||
    (window.until !== null && (until === null || until > window.until))
  )
    return "timing";
  return from !== null && from > Date.now() ? "condition" : until;
}

export function priorDeadline(
  prior: readonly { instruction: number; at: number; limit: Restrictions[string] | undefined }[],
  head: string,
  timezone: string | undefined,
  until: number | null,
) {
  for (const { instruction, at, limit } of prior) {
    if (!limit) continue;
    const source = `earlier instruction ${instruction}`;
    const end = grantLimit(head, limit.pin, limit.timing, at, timezone);
    if (end === "revision")
      return { hold: `the restriction in ${source} could not be matched to this PR and revision` };
    if (end === "timing") return { hold: `the timing in ${source} could not be verified` };
    if (end === "condition") return { hold: `the wait in ${source} has not ended` };
    if (end !== null) {
      if (end <= Date.now()) return { hold: `the deadline in ${source} has passed` };
      until = Math.min(until ?? Infinity, end);
    }
  }
  return until === null || until > Date.now() ? until : { hold: "the merge permission expired during verification" };
}

export function validateGrants(
  parsed: Record<string, unknown>,
  reply: string,
  { instructedAt, timezone, reviewed, restrictions }: GrantEvidence,
  earlier?: readonly { instruction: number; at: number; restrictions: Restrictions }[],
) {
  const { source, decisions } = parsed;
  if (parsed.prior !== "clear") return { consent: false, reason: "earlier restrictions were not resolved" } as const;
  const checked = grantsByPull.safeParse(parsed.grants);
  if (!checked.success) throw new InvalidDecision("invalid PR grant");
  const entries = Object.entries(checked.data);
  if (!entries.length) throw new InvalidDecision("empty grants");
  if (source === "answer") {
    if (entries.length !== 1 || !Array.isArray(decisions) || decisions.length !== 1 || decisions[0] !== "merge")
      return { consent: false, reason: "the reply must answer just one pending merge decision" };
  } else if (source !== "instruction") throw new InvalidDecision("unknown source of merge consent");
  const grants: Record<string, number | null | "revision" | "condition" | "timing"> = {};
  for (const [id, { from, until, pin, timing }] of entries) {
    const ref = id.toLowerCase();
    if (Object.hasOwn(grants, ref)) throw new InvalidDecision("duplicate PR grant");
    const timed = from !== null || until !== null;
    const required = restrictions[ref];
    if (!required)
      return { consent: false, reason: "the policy check named a PR outside the requested scope" } as const;
    if (
      (!required.timing && timed) ||
      (required.timing && (typeof timing !== "string" || hashId([timing], 64) !== required.timing)) ||
      (timed ? typeof timing !== "string" || !timing.trim() || !reply.includes(timing) : timing != null)
    ) {
      grants[ref] = "timing";
      continue;
    }
    if (required.pin && (pin === null || hashId([pin.toLowerCase()], 64) !== required.pin)) {
      grants[ref] = "revision";
      continue;
    }
    const current = grantLimit(reviewed[ref]?.head, pin, timing ?? null, instructedAt, timezone, {
      from: instant(from),
      until: instant(until),
    });
    if (typeof current === "string" || !earlier?.length) {
      grants[ref] = current;
      continue;
    }
    const deadline = priorDeadline(
      earlier.map(({ instruction, at, restrictions }) => ({ instruction, at, limit: restrictions[ref] })),
      reviewed[ref]?.head ?? "",
      timezone,
      current,
    );
    if (deadline !== null && typeof deadline === "object") {
      swallow("auto-pilot: prior limit", deadline.hold);
      grants[ref] = "condition";
    } else grants[ref] = deadline;
  }
  return { consent: true, source, grants } as const;
}

export function permission(
  result: Record<string, unknown>,
  ref: string,
  requested: ReadonlySet<string>,
  allowAnswer: boolean,
  personal: boolean,
) {
  const hold = (why: string) => ({ hold: why }) as const;
  const reason = typeof result.reason === "string" ? result.reason : undefined;
  if (result.consent === "ask") return { ask: reason ?? refusalReasons.get("scope")! } as const;
  if (result.consent !== true) return hold(reason ?? "the independent policy check declined this merge");
  const grants = result.grants as Record<string, unknown> | undefined;
  if (!grants || !Object.hasOwn(grants, ref)) return hold("the policy check did not confirm this PR");
  if (!Object.keys(grants).every((pr) => requested.has(pr)))
    return hold("the policy check named a PR outside the requested scope");
  if (result.source === "answer" && !allowAnswer)
    return hold("the reply does not match a single verified merge proposal");
  if (result.source !== "instruction" && result.source !== "answer")
    return hold("the policy verdict did not identify a source of consent");
  if (!allowAnswer && !personal) return hold("the merge instruction is not a personal message");
  const until = grants[ref];
  if (until === "revision") return { ask: refusalReasons.get("revision")! } as const;
  if (until === "condition") return hold(refusalReasons.get("condition")!);
  if (until === "timing") return hold("the time window does not match the current reply");
  if (until !== null && (typeof until !== "number" || !Number.isSafeInteger(until) || until <= Date.now()))
    return hold("the merge permission has expired or its deadline is invalid");
  return { until, answer: result.source === "answer" } as const;
}
