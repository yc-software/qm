import { InvalidDecision, type annotations, type Restrictions } from "./merge-choices.ts";
import { permissionWindow } from "./merge-time.ts";
import { hashId } from "../util/crypto.ts";

export const refusalReasons = new Map([
  ["denied", "the person did not authorize this merge"],
  ["condition", "a condition of the request has not been met"],
  ["policy", "the current policy holds this merge"],
  ["scope", "the requested merge or its scope needs clarification"],
  ["disclosure", "the necessary disclosure or its acceptance is missing"],
  ["revision", "the request does not clearly cover this revision"],
]);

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
) {
  if (pin !== null && !head?.startsWith(pin.toLowerCase())) return "revision";
  if (!timing) return null;
  const window = permissionWindow(timing, at, timezone);
  if (
    !window ||
    !Number.isSafeInteger(window.from) ||
    window.from < at ||
    (window.until !== null && (!Number.isSafeInteger(window.until) || window.until <= window.from))
  )
    return "timing";
  return window.from > Date.now() ? "condition" : window.until;
}

export function validateGrants(
  parsed: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  { timings, pins }: Pick<ReturnType<typeof annotations>, "timings" | "pins">,
  { instructedAt, timezone, reviewed, restrictions }: GrantEvidence,
) {
  const { source, decisions } = parsed;
  if (parsed.prior !== "clear") return { consent: false, reason: "earlier restrictions were not resolved" } as const;
  if (!allowed.size) throw new InvalidDecision("empty permission set");
  if (source === "answer") {
    if (allowed.size !== 1 || !Array.isArray(decisions) || decisions.length !== 1 || decisions[0] !== "merge")
      return { consent: false, reason: "the reply must answer just one pending merge decision" };
  } else if (source !== "instruction") throw new InvalidDecision("unknown source of merge consent");
  const grants: Record<string, number | null | "revision" | "condition" | "timing"> = {};
  for (const ref of allowed) {
    const timing = timings[ref],
      pin = pins[ref]?.toLowerCase();
    const required = restrictions[ref];
    if (!required)
      return { consent: false, reason: "the policy check named a PR outside the requested scope" } as const;
    if (required.timing !== (timing ? hashId([timing], 64) : null)) {
      grants[ref] = "timing";
      continue;
    }
    if (required.pin !== (pin ? hashId([pin], 64) : null)) {
      grants[ref] = "revision";
      continue;
    }
    grants[ref] = grantLimit(reviewed[ref]?.head, pin ?? null, timing ?? null, instructedAt, timezone);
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
  return { until } as const;
}
