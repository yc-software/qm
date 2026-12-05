import { addDays, differenceInCalendarDays, isSameDay } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { relTime } from "./ui.ts";
import {
  cronFires,
  cronRhythm,
  cronWords,
  intervalRhythm,
  parseCron,
  type Rhythm,
  type ScheduleWords,
} from "./cron-expression.ts";

export interface CronSchedule {
  everyMs?: number;
  firstFireAt?: number;
  cron?: string;
  timezone?: string;
}

export interface CronTimingView {
  schedule: CronSchedule;
  enabled: boolean;
  archived?: boolean;
  createdAt: number;
  lastFiredAt?: number;
  nextFireAt?: number;
}

const INTERVAL_UNITS: Array<[size: number, unit: string, short: string]> = [
  [604_800_000, "week", "week"],
  [86_400_000, "day", "day"],
  [3_600_000, "hour", "hour"],
  [60_000, "minute", "min"],
];

function intervalWords(ms: number): ScheduleWords {
  for (const [size, unit, short] of INTERVAL_UNITS) {
    if (ms < size || ms % size !== 0) continue;
    const n = ms / size;
    const plural = n === 1 || short === "min" ? short : `${short}s`;
    const lead = n === 1 ? `Every ${short}` : `Every ${n} ${plural}`;
    return { sentence: n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`, lead, sub: "" };
  }
  const minutes = (ms / 60_000).toFixed(1);
  const amount =
    ms >= 60_000 ? `${minutes.endsWith(".0") ? minutes.slice(0, -2) : minutes} min` : `${Math.round(ms / 1000)} sec`;
  return { sentence: `Every ${amount}`, lead: `Every ${amount}`, sub: "" };
}

function expressionOf(schedule: CronSchedule): string {
  return (schedule.cron ?? "").split(" ").filter(Boolean).join(" ");
}

export function scheduleWords(schedule: CronSchedule, now = Date.now()): ScheduleWords {
  if (schedule.cron) {
    const fields = parseCron(schedule.cron);
    const words = fields && cronWords(fields);
    if (words) return words;
    const expression = expressionOf(schedule);
    return { sentence: `Custom: ${expression}`, lead: expression, sub: "Custom" };
  }
  if (schedule.everyMs != null) return intervalWords(schedule.everyMs);
  if (schedule.firstFireAt == null) return { sentence: "Once", lead: "Once", sub: "" };
  const at = formatCronDateTime(schedule.firstFireAt, now, schedule.timezone);
  return { sentence: `Once, ${at}`, lead: at, sub: "Once" };
}

export function describeSchedule(schedule: CronSchedule): string {
  return scheduleWords(schedule).sentence;
}

export function scheduleRhythm(schedule: CronSchedule): Rhythm {
  if (schedule.cron) {
    const fields = parseCron(schedule.cron);
    return fields ? cronRhythm(fields) : "rare";
  }
  return schedule.everyMs != null ? intervalRhythm(schedule.everyMs) : "once";
}

export function scheduleFires(
  schedule: CronSchedule,
  from: number,
  opts: { until?: number; count?: number; anchor?: number },
): number[] {
  if (schedule.cron) {
    const fields = parseCron(schedule.cron);
    const timeZone = calendarTimezone(schedule);
    return fields && timeZone && isTimezone(timeZone) ? cronFires(fields, timeZone, from, opts) : [];
  }
  const until = opts.until ?? Number.POSITIVE_INFINITY;
  const first = opts.anchor ?? schedule.firstFireAt ?? from + (schedule.everyMs ?? 0);
  if (schedule.everyMs == null) return first >= from && first < until ? [first] : [];
  const fires: number[] = [];
  const skipped = Math.max(0, Math.ceil((from - first) / schedule.everyMs));
  const count = opts.count ?? Number.POSITIVE_INFINITY;
  for (let at = first + skipped * schedule.everyMs; at < until && fires.length < count; at += schedule.everyMs)
    fires.push(at);
  return fires;
}

export function cronScheduleDetail(c: CronTimingView): string {
  const words = describeSchedule(c.schedule);
  if (c.schedule.cron) {
    const tz = c.schedule.timezone?.trim();
    return `${words} · ${expressionOf(c.schedule)} (${tz || "default timezone"})`;
  }
  if (c.schedule.everyMs == null || c.schedule.firstFireAt == null || c.lastFiredAt != null) return words;
  return `${words}, first run ${formatCronDateTime(c.schedule.firstFireAt, Date.now(), c.schedule.timezone)}`;
}

export function countdown(at: number, now = Date.now()): string {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes <= 0) return "due now";
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes < 1440) return minutes % 60 ? `in ${Math.floor(minutes / 60)}h ${minutes % 60}m` : `in ${minutes / 60}h`;
  return "";
}

export function cronNextFire(c: CronTimingView): number | null {
  if (c.archived || !c.enabled) return null;
  if (c.nextFireAt != null && Number.isFinite(c.nextFireAt)) return c.nextFireAt;
  if (c.schedule.cron) return null;
  if (c.lastFiredAt == null) return c.schedule.firstFireAt ?? c.createdAt;
  if (c.schedule.everyMs == null) return null;
  return c.lastFiredAt + c.schedule.everyMs;
}

export function cronRunSummary(c: CronTimingView, now = Date.now()): string {
  const next = cronNextFire(c);
  const tz = c.schedule.cron ? calendarTimezone(c.schedule) : c.schedule.timezone;
  if (next != null) return `${next <= now ? "due" : "next"} ${formatCronDateTime(next, now, tz)}`;
  if (c.lastFiredAt != null) return `last ${relTime(c.lastFiredAt)}`;
  if (c.schedule.firstFireAt != null) return `first ${formatCronDateTime(c.schedule.firstFireAt, now, tz)}`;
  return "never fired";
}

export function cronRunSummaryTitle(c: CronTimingView): string {
  const tz = c.schedule.cron ? calendarTimezone(c.schedule) : c.schedule.timezone;
  const next = cronNextFire(c);
  if (next != null) return `Next run: ${formatTitleDateTime(next, tz)}`;
  if (c.lastFiredAt != null) return `Last fired: ${formatTitleDateTime(c.lastFiredAt, tz)}`;
  if (c.schedule.firstFireAt != null) return `First run: ${formatTitleDateTime(c.schedule.firstFireAt, tz)}`;
  return "Never fired";
}

export function formatCronDateTime(ms: number, now = Date.now(), timeZone?: string): string {
  const date = new Date(ms);
  const today = new Date(now);
  if (timeZone) {
    const zonedDate = zoned(ms, timeZone);
    const zonedToday = zoned(now, timeZone);
    if (zonedDate && zonedToday) {
      const time = formatTime(ms, timeZone);
      if (isSameDay(zonedDate, zonedToday)) return time;
      if (isSameDay(zonedDate, addDays(zonedToday, 1))) return `tomorrow ${time}`;
      const dateOpts: Intl.DateTimeFormatOptions =
        zonedDate.getFullYear() === zonedToday.getFullYear()
          ? { month: "short", day: "numeric", timeZone }
          : { month: "short", day: "numeric", year: "numeric", timeZone };
      return `${date.toLocaleDateString([], dateOpts)} ${time}`;
    }
  }
  const time = formatTime(ms);
  if (isSameDay(date, today)) return time;
  if (isSameDay(date, addDays(today, 1))) return `tomorrow ${time}`;
  const dateOpts: Intl.DateTimeFormatOptions =
    date.getFullYear() === today.getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" };
  return `${date.toLocaleDateString([], dateOpts)} ${time}`;
}

function calendarTimezone(schedule: { timezone?: string }): string | undefined {
  const configured = schedule.timezone?.trim();
  if (configured) return configured;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

const TIMEZONE_VALIDITY = new Map<string, boolean>();

export function isTimezone(timeZone: string): boolean {
  let valid = TIMEZONE_VALIDITY.get(timeZone);
  if (valid === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      valid = true;
    } catch {
      valid = false;
    }
    TIMEZONE_VALIDITY.set(timeZone, valid);
  }
  return valid;
}

function zoned(ms: number, timeZone: string): TZDate | null {
  if (!isTimezone(timeZone)) return null;
  try {
    const date = new TZDate(ms, timeZone);
    return Number.isNaN(date.getFullYear()) ? null : date;
  } catch {
    return null;
  }
}

function formatTime(ms: number, timeZone?: string): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
}

function formatTitleDateTime(ms: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat([], {
      dateStyle: "medium",
      timeStyle: "short",
      ...(timeZone ? { timeZone } : {}),
    }).format(ms);
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function timezoneLabel(timeZone: string | undefined): string {
  const zone = timeZone?.trim() || calendarTimezone({});
  if (!zone || !isTimezone(zone)) return zone ?? "";
  const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" })
    .formatToParts(Date.now())
    .find((p) => p.type === "timeZoneName")?.value;
  return part && !part.startsWith("GMT") ? part : zone;
}

export function browserTimezone(): string | undefined {
  return calendarTimezone({});
}

export function scheduleZone(schedule: CronSchedule): string | undefined {
  const zone = schedule.cron ? calendarTimezone(schedule) : undefined;
  return zone && isTimezone(zone) ? zone : undefined;
}

export function foreignZoneLabel(schedule: CronSchedule): string {
  const zone = scheduleZone(schedule);
  if (!zone || zone === calendarTimezone({})) return "";
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(Date.now());
  return parts.find((part) => part.type === "timeZoneName")?.value ?? zone;
}

export function dayLabel(at: number, now = Date.now(), timeZone?: string): string {
  const day = (timeZone && zoned(at, timeZone)) || new Date(at);
  const today = (timeZone && zoned(now, timeZone)) || new Date(now);
  const offset = differenceInCalendarDays(day, today);
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  if (offset === -1) return "Yesterday";
  const zone = timeZone ? { timeZone } : {};
  if (offset > 1 && offset < 7) return new Date(at).toLocaleDateString([], { weekday: "long", ...zone });
  const year = day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const };
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric", ...year, ...zone });
}

export function clockLabel(at: number, timeZone?: string): string {
  return formatTime(at, timeZone);
}

export function startOfLocalDay(now: number): number {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}
