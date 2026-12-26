import { nextIntervalSlot } from "../../plugins/chassis/src/cron.ts";
import { Cron as Croner } from "croner";
import type { CronSchedule } from "../triggers/types.ts";
import { isObj } from "../util/objects.ts";

export const DEFAULT_CRON_TIMEZONE = "America/Los_Angeles";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_RECURRING_CRON_MS = 60_000;
const PAST_FIRE_GRACE_MS = 5 * 60_000;

export interface NormalizedSchedule {
  schedule: CronSchedule;
  nextFireAt?: number;
}

function scheduleComboError(has: (key: keyof CronSchedule) => boolean): string | undefined {
  if (has("until") && !has("everyMs")) return "schedule.until requires schedule.everyMs";
  if (has("cron"))
    return has("everyMs") || has("firstFireAt")
      ? "schedule.cron cannot be combined with everyMs or firstFireAt"
      : undefined;
  return has("timezone") ? "schedule.timezone requires schedule.cron" : undefined;
}

export function userScheduleFromBody(
  value: unknown,
  defaultTimezone: string = DEFAULT_CRON_TIMEZONE,
): CronSchedule | null {
  if (!isObj(value)) return null;
  const has = (key: keyof CronSchedule) => Object.hasOwn(value, key);
  if (scheduleComboError(has)) return null;
  if (has("cron")) {
    const timezone = has("timezone") ? value.timezone : defaultTimezone;
    return typeof value.cron === "string" && typeof timezone === "string" ? { cron: value.cron, timezone } : null;
  }
  if (!has("everyMs") && !has("firstFireAt")) return null;
  if (has("everyMs") && typeof value.everyMs !== "number") return null;
  if (has("until") && typeof value.until !== "number") return null;
  if (has("firstFireAt") && typeof value.firstFireAt !== "number") return null;
  return {
    ...(has("everyMs") ? { everyMs: value.everyMs as number } : {}),
    ...(has("until") ? { until: value.until as number } : {}),
    ...(has("firstFireAt") ? { firstFireAt: value.firstFireAt as number } : {}),
  };
}

export function intervalEnd(schedule: CronSchedule): string {
  return schedule.until === undefined ? "" : ` until ${new Date(schedule.until).toISOString()}`;
}

export function isOneShotSchedule(schedule: CronSchedule): boolean {
  return schedule.everyMs == null && schedule.cron == null;
}

export function isCalendarSchedule(schedule: CronSchedule): boolean {
  return schedule.cron !== undefined;
}

function finiteEpochMs(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a finite integer timestamp in ms`);
  return value;
}

function finitePositiveMs(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer number of ms`);
  return value;
}

function normalizeTimezone(input: string | undefined, fallback: string = DEFAULT_CRON_TIMEZONE): string {
  const tz = input?.trim() || fallback.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`invalid IANA timezone: ${tz}`);
  }
  return tz;
}

function normalizeCronExpression(input: string): string {
  const cron = input.trim().replace(/\s+/g, " ");
  if (cron.split(" ").length !== 5) throw new Error("schedule.cron must be a 5-field cron expression");
  return cron;
}

function calendarJob(schedule: CronSchedule): Croner {
  if (!schedule.cron) throw new Error("schedule.cron is required");
  return new Croner(schedule.cron, { timezone: normalizeTimezone(schedule.timezone), paused: true, mode: "5-part" });
}

function nextCalendarFireAfter(schedule: CronSchedule, after: number): number | undefined {
  const next = calendarJob(schedule).nextRun(new Date(after));
  return next ? next.getTime() : undefined;
}

function utcOffsetMs(at: number, timeZone: string): number {
  const field = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" } as const;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", ...field }).formatToParts(new Date(at));
  const part = (type: keyof typeof field) => Number(parts.find((p) => p.type === type)?.value);
  const wallClock = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
  return wallClock - (at - (at % 60_000));
}

export function firesAtMostDaily(schedule: CronSchedule, from: number): boolean {
  if (!isCalendarSchedule(schedule)) return schedule.everyMs === undefined;
  const job = calendarJob(schedule);
  const timezone = normalizeTimezone(schedule.timezone);
  const weekLater = from + 7 * DAY_MS;
  const end = weekLater - (utcOffsetMs(weekLater, timezone) - utcOffsetMs(from, timezone));
  let cursor = from - 1;
  for (let fires = 0; fires <= 7; fires++) {
    const next = job.nextRun(new Date(cursor))?.getTime();
    if (next === undefined || next >= end) return true;
    cursor = next;
  }
  return false;
}

export function normalizeSchedule(
  input: CronSchedule,
  now: number,
  defaultTimezone: string = DEFAULT_CRON_TIMEZONE,
): NormalizedSchedule {
  const comboError = scheduleComboError((key) => input[key] !== undefined);
  if (comboError) throw new Error(comboError);
  if (input.cron !== undefined) {
    if (typeof input.cron !== "string" || input.cron.trim() === "")
      throw new Error("schedule.cron must be a non-empty string");
    const schedule = {
      cron: normalizeCronExpression(input.cron),
      timezone: normalizeTimezone(input.timezone, defaultTimezone),
    };
    const nextFireAt = nextCalendarFireAfter(schedule, now);
    if (nextFireAt === undefined) throw new Error("schedule.cron has no future fire time");
    return { schedule, nextFireAt };
  }

  if (input.everyMs !== undefined && input.everyMs >= DAY_MS) {
    throw new Error(
      "schedule.everyMs >= 24h is almost always a clock-time schedule in disguise — it anchors to an " +
        "arbitrary epoch, has no timezone, and drifts with DST. Use {cron,timezone} for daily/weekly/monthly " +
        'runs (e.g. { cron: "30 7 * * 1-5", timezone: "America/Los_Angeles" }). Reserve everyMs for ' +
        "genuine sub-day polling where wall-clock time does not matter.",
    );
  }

  const everyMs = finitePositiveMs(input.everyMs, "schedule.everyMs");
  const firstFireAt =
    finiteEpochMs(input.firstFireAt, "schedule.firstFireAt") ?? (everyMs !== undefined ? now + everyMs : now);
  const until = finiteEpochMs(input.until, "schedule.until");
  if (until !== undefined && (until < firstFireAt || !Number.isFinite(new Date(until).getTime())))
    throw new Error("schedule.until must be a valid timestamp at or after the first run");
  const schedule = {
    ...(everyMs !== undefined ? { everyMs } : {}),
    firstFireAt,
    ...(until !== undefined ? { until } : {}),
  };
  return { schedule, nextFireAt: firstFireAt };
}

export function validateUserSchedule(schedule: CronSchedule, now: number = Date.now()): void {
  if (schedule.everyMs !== undefined && schedule.everyMs < MIN_RECURRING_CRON_MS) {
    throw new Error(`schedule.everyMs must be at least ${MIN_RECURRING_CRON_MS}ms`);
  }
  if (schedule.firstFireAt !== undefined && schedule.firstFireAt < now - PAST_FIRE_GRACE_MS) {
    throw new Error(
      `schedule.firstFireAt (${schedule.firstFireAt}) is in the past — it is now ` +
        `${new Date(now).toISOString()} (${now} epoch ms). Recompute the fire time from this clock; ` +
        'for "send now" pass the current epoch ms.',
    );
  }
}

export function recoverNextFireAt(
  schedule: CronSchedule,
  createdAt: number,
  lastFiredAt: number | undefined,
  nextFireAt: number | undefined,
): number | undefined {
  if (nextFireAt !== undefined) return finiteEpochMs(nextFireAt, "nextFireAt");
  if (isCalendarSchedule(schedule)) return nextCalendarFireAfter(schedule, lastFiredAt ?? createdAt);
  if (lastFiredAt === undefined) return finiteEpochMs(schedule.firstFireAt, "schedule.firstFireAt") ?? createdAt;
  return advanceNextFireAt(schedule, lastFiredAt);
}

export function advanceNextFireAt(schedule: CronSchedule, firedAt: number): number | undefined {
  if (isCalendarSchedule(schedule)) return nextCalendarFireAfter(schedule, firedAt);
  const everyMs = finitePositiveMs(schedule.everyMs, "schedule.everyMs");
  if (everyMs === undefined) return undefined;
  return nextIntervalSlot(schedule, firedAt);
}
