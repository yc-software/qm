import { parse } from "chrono-node/en";
import { advanceNextFireAt } from "../cron/schedule.ts";

type Window = { from: number; until: number | null; exact?: true };

export function timeEvidence(quote: string) {
  const phrase = quote.toLowerCase().trim();
  const [reading, other] = parse(phrase, { instant: new Date(0), timezone: 0 });
  if (!reading || other || reading.end || reading.text !== phrase) return;
  const tags = reading.tags();
  if (phrase === "today" || phrase === "tomorrow") return { day: Number(phrase === "tomorrow") } as const;
  if (tags.has("result/relativeDate")) {
    if (!reading.start.isCertain("day") || [...tags].some((tag) => !tag.startsWith("result/relativeDate"))) return;
    const relation = phrase.split(" ", 1)[0];
    if (relation !== "within" && relation !== "after" && relation !== "in") return;
    const duration = reading.date().getTime();
    if (!Number.isSafeInteger(duration) || duration <= 0) return;
    return { duration, deadline: relation === "within" } as const;
  }
  const { start } = reading;
  if (
    !tags.has("parser/ENTimeExpressionParser") ||
    !start.isCertain("hour") ||
    !start.isCertain("meridiem") ||
    start.isCertain("timezoneOffset") ||
    start.isCertain("day") ||
    start.isCertain("weekday") ||
    start.isCertain("second")
  )
    return;
  return { hour: start.get("hour"), minute: start.get("minute") ?? 0 } as const;
}

export function permissionWindow(quote: string, at: number, timezone: string | undefined): Window | undefined {
  if (!Number.isSafeInteger(at)) return;
  const reading = timeEvidence(quote);
  if (!reading) return;
  if (reading.duration !== undefined) {
    const bound = at + reading.duration;
    if (!Number.isSafeInteger(bound)) return;
    return reading.deadline ? { from: at, until: bound } : { from: bound, until: null };
  }
  if (!timezone) return;
  if (reading.day !== undefined) {
    const day = { cron: "0 0 * * *", timezone };
    const midnight = advanceNextFireAt(day, at);
    if (midnight === undefined) return;
    if (reading.day === 0) return { from: at, until: midnight };
    const following = advanceNextFireAt(day, midnight);
    return following === undefined ? undefined : { from: midnight, until: following };
  }
  if (reading.hour === null) return;
  const from = advanceNextFireAt({ cron: `${reading.minute} ${reading.hour} * * *`, timezone }, at - 1);
  if (from !== undefined) return { from, until: null, exact: true };
}
