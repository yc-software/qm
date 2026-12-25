import { calendarDay, durationBound, InvalidDecision, type Restrictions } from "./merge-choices.ts";
import { advanceNextFireAt } from "../cron/schedule.ts";
import { hashId } from "../util/crypto.ts";
import { isPullKey } from "./pull-watch.ts";

export const refusalReasons = new Map([
  ["denied", "the person did not authorize this merge"],
  ["condition", "a condition of the request has not been met"],
  ["policy", "the current policy holds this merge"],
  ["scope", "the requested merge or its scope needs clarification"],
  ["disclosure", "the necessary disclosure or its acceptance is missing"],
  ["revision", "the request does not clearly cover this revision"],
]);
function instant(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string") throw new InvalidDecision("invalid permission window");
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

function anchoredWindow(
  timing: string,
  at: number,
  timezone: string | undefined,
  start: number | null,
  end: number | null,
) {
  if (!Number.isSafeInteger(at) || (start !== null && start < at)) return false;
  if (end !== null && end <= (start ?? at)) return false;
  const phrase = timing.trim().toLowerCase();
  const duration = durationBound(phrase);
  if (duration) {
    const bound = at + duration.ms;
    return duration.relation === "within" ? end !== null && end <= bound : start !== null && start >= bound;
  }
  if (!timezone) return false;
  if (calendarDay(phrase)) {
    const day = { cron: "0 0 * * *", timezone };
    const midnight = advanceNextFireAt(day, at);
    if (!midnight || end === null) return false;
    if (phrase === "today") return end <= midnight;
    const following = advanceNextFireAt(day, midnight);
    return start !== null && start >= midnight && following !== undefined && end <= following;
  }
  if (!phrase.startsWith("at ") || start === null || start % 60000 !== 0) return false;
  const format = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" });
  const rendered = format.format(start).toLowerCase().replace(":00", "").replace(" ", "");
  return phrase.slice(3).replace(" ", "") === rendered;
}

export function validateGrants(
  parsed: Record<string, unknown>,
  reply: string,
  { instructedAt, timezone, reviewed, restrictions }: GrantEvidence,
) {
  const { source, decisions } = parsed;
  if (parsed.prior !== "clear") return { consent: false, reason: "earlier restrictions were not resolved" } as const;
  if (!parsed.grants || typeof parsed.grants !== "object" || Array.isArray(parsed.grants))
    throw new InvalidDecision("missing approved PRs");
  const entries = Object.entries(parsed.grants);
  if (!entries.length) throw new InvalidDecision("empty grants");
  if (source === "answer") {
    if (entries.length !== 1 || !Array.isArray(decisions) || decisions.length !== 1 || decisions[0] !== "merge")
      return { consent: false, reason: "the reply must answer just one pending merge decision" };
  } else if (source !== "instruction") throw new InvalidDecision("unknown source of merge consent");
  const grants: Record<string, number | null | "revision" | "condition" | "timing"> = {};
  for (const [id, item] of entries) {
    const ref = id.toLowerCase();
    if (!isPullKey(`github.com/${ref}`) || Object.hasOwn(grants, ref) || !item || typeof item !== "object")
      throw new InvalidDecision("invalid PR grant");
    const { from, until, pin, timing } = item as Record<string, unknown>;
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
    if (pin !== null && (typeof pin !== "string" || !pin)) throw new InvalidDecision("invalid revision limit");
    if (
      (required.pin && (pin === null || hashId([pin.toLowerCase()], 64) !== required.pin)) ||
      (pin !== null && !reviewed[ref]?.head.startsWith(pin.toLowerCase()))
    ) {
      grants[ref] = "revision";
      continue;
    }
    const start = instant(from),
      end = instant(until);
    if (typeof timing === "string" && !anchoredWindow(timing, instructedAt, timezone, start, end))
      grants[ref] = "timing";
    else grants[ref] = start !== null && start > Date.now() ? "condition" : end;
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
