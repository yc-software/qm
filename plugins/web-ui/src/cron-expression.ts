import { TZDate } from "@date-fns/tz";

interface CronFields {
  minutes: number[];
  hours: number[];
  monthDays: number[];
  months: number[];
  weekdays: number[];
}

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const shortNames = (names: string[]): string[] => names.map((name) => name.slice(0, 3).toUpperCase());
const WEEKDAY_TOKENS = shortNames(WEEKDAYS);
const MONTH_TOKENS = shortNames(MONTHS);

function fieldNumber(token: string, names: readonly string[], nameOffset: number): number | null {
  const named = names.indexOf(token.toUpperCase());
  if (named >= 0) return named + nameOffset;
  if (!token || [...token].some((ch) => ch < "0" || ch > "9")) return null;
  return Number(token);
}

function expandField(field: string, min: number, max: number, names: readonly string[] = []): number[] | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepText, extra] = part.split("/");
    if (!range || extra !== undefined) return null;
    const step = stepText === undefined ? 1 : fieldNumber(stepText, [], 0);
    if (!step) return null;
    let from = min;
    let to = max;
    if (range !== "*") {
      const [first, last, more] = range.split("-");
      if (more !== undefined) return null;
      const start = fieldNumber(first!, names, min);
      const openEnd = stepText === undefined ? start : max;
      const end = last === undefined ? openEnd : fieldNumber(last, names, min);
      if (start === null || end === null || start < min || end > max || start > end) return null;
      from = start;
      to = end;
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression: string): CronFields | null {
  const parts = expression.split(" ").filter(Boolean);
  if (parts.length !== 5) return null;
  const minutes = expandField(parts[0]!, 0, 59);
  const hours = expandField(parts[1]!, 0, 23);
  const monthDays = expandField(parts[2]!, 1, 31);
  const months = expandField(parts[3]!, 1, 12, MONTH_TOKENS);
  const rawWeekdays = expandField(parts[4]!, 0, 7, WEEKDAY_TOKENS);
  if (!minutes || !hours || !monthDays || !months || !rawWeekdays) return null;
  const weekdays = [...new Set(rawWeekdays.map((day) => day % 7))].sort((a, b) => a - b);
  return { minutes, hours, monthDays, months, weekdays };
}

function firesOn(fields: CronFields, day: Date): boolean {
  if (!fields.months.includes(day.getMonth() + 1)) return false;
  const onMonthDay = fields.monthDays.includes(day.getDate());
  const onWeekday = fields.weekdays.includes(day.getDay());
  if (fields.monthDays.length === 31 || fields.weekdays.length === 7) return onMonthDay && onWeekday;
  return onMonthDay || onWeekday;
}

const MAX_SCAN_DAYS = 1500;

export function cronFires(
  fields: CronFields,
  timeZone: string,
  from: number,
  opts: { until?: number; count?: number },
): number[] {
  const start = new TZDate(from, timeZone);
  if (Number.isNaN(start.getTime())) return [];
  const until = opts.until ?? Number.POSITIVE_INFINITY;
  const count = opts.count ?? Number.POSITIVE_INFINITY;
  const fires: number[] = [];
  for (let offset = 0; offset < MAX_SCAN_DAYS && fires.length < count; offset++) {
    const day = new TZDate(start.getFullYear(), start.getMonth(), start.getDate() + offset, timeZone);
    if (day.getTime() >= until) break;
    if (!firesOn(fields, day)) continue;
    const today = new Set<number>();
    for (const hour of fields.hours) {
      for (const minute of fields.minutes) {
        const at = new TZDate(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, timeZone).getTime();
        if (at >= from && at < until) today.add(at);
      }
    }
    fires.push(...[...today].sort((a, b) => a - b));
  }
  return fires.slice(0, count);
}

function clockTime(hour: number, minute: number): string {
  return new Date(Date.UTC(2000, 0, 1, hour, minute)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
}

function wordList(items: string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}

export function fieldStep(values: number[], span: number): number | null {
  if (values.length === span) return 1;
  const step = values[1] ?? 0;
  if (values[0] !== 0 || !step || span % step !== 0 || values.length !== span / step) return null;
  return values.every((value, i) => value === i * step) ? step : null;
}

function isRun(values: number[]): boolean {
  return values.every((value, i) => i === 0 || value === values[i - 1]! + 1);
}

const minuteMark = (minute: number): string => `:${String(minute).padStart(2, "0")}`;

interface TimeWords {
  times: string;
  repeats: boolean;
  lead: string;
  more: string;
}

function timeWords({ hours, minutes }: CronFields): TimeWords | null {
  const everyHour = hours.length === 24;
  const minuteStep = fieldStep(minutes, 60);
  const minutely = minuteStep === 1 ? "Every minute" : `Every ${minuteStep} minutes`;
  const at = minutes.length === 1 ? `at ${minuteMark(minutes[0]!)}` : "";
  if (everyHour && minuteStep) return { times: minutely, repeats: true, lead: `Every ${minuteStep} min`, more: "" };
  if (everyHour && at) return { times: `Every hour ${at}`, repeats: true, lead: "Every hour", more: at };
  if (everyHour) return null;
  const hourStep = fieldStep(hours, 24);
  if (hourStep && at) {
    const more = minutes[0] ? at : "";
    return { times: `Every ${hourStep} hours ${more}`.trim(), repeats: true, lead: `Every ${hourStep} hours`, more };
  }
  const count = hours.length * minutes.length;
  if (count <= 6) {
    const clocks = hours.flatMap((hour) => minutes.map((minute) => clockTime(hour, minute)));
    return { times: wordList(clocks), repeats: false, lead: clocks[0]!, more: count > 1 ? `+${count - 1} more` : "" };
  }
  if (!isRun(hours)) return null;
  const window = `from ${clockTime(hours[0]!, 0)} to ${clockTime((hours.at(-1)! + 1) % 24, 0)}`;
  if (minuteStep)
    return { times: `${minutely} ${window}`, repeats: true, lead: `Every ${minuteStep} min`, more: window };
  if (at) return { times: `Every hour ${at} ${window}`, repeats: true, lead: "Every hour", more: window };
  return null;
}

interface DayWords {
  days: string;
  onDays: string;
}

function weekdayWords(weekdays: number[]): DayWords {
  const key = weekdays.join("");
  if (key === "12345") return { days: "Weekdays", onDays: "on weekdays" };
  if (key === "06") return { days: "Weekends", onDays: "on weekends" };
  if (weekdays.length === 1) {
    const name = WEEKDAYS[weekdays[0]!]!;
    return { days: `Every ${name}`, onDays: `on ${name}s` };
  }
  const names = wordList(weekdays.map((day) => WEEKDAYS[day]!.slice(0, 3)));
  return { days: names, onDays: `on ${names}` };
}

function dayWords(fields: CronFields): DayWords | null {
  const anyMonthDay = fields.monthDays.length === 31;
  const anyWeekday = fields.weekdays.length === 7;
  const anyMonth = fields.months.length === 12;
  if (anyMonthDay && anyWeekday && anyMonth) return { days: "Every day", onDays: "" };
  if (anyMonthDay && anyMonth) return weekdayWords(fields.weekdays);
  if (!anyWeekday) return null;
  const dates = wordList(fields.monthDays.map(ordinal));
  if (anyMonth) return { days: `Monthly on the ${dates}`, onDays: `on the ${dates} of the month` };
  if (anyMonthDay) return null;
  const months = wordList(fields.months.map((month) => MONTHS[month - 1]!));
  if (fields.months.length === 1 && fields.monthDays.length === 1) {
    const date = `${months} ${fields.monthDays[0]}`;
    return { days: `Every ${date}`, onDays: `on ${date}` };
  }
  return { days: `On the ${dates} of ${months}`, onDays: `on the ${dates} of ${months}` };
}

export interface ScheduleWords {
  sentence: string;
  lead: string;
  sub: string;
}

export function cronWords(fields: CronFields): ScheduleWords | null {
  const time = timeWords(fields);
  const day = dayWords(fields);
  if (!time || !day) return null;
  const qualifier = day.onDays ? day.days : "";
  const sub = [qualifier, time.more].filter(Boolean).join(" · ");
  if (!time.repeats) return { sentence: `${day.days} at ${time.times}`, lead: time.lead, sub };
  return { sentence: [time.times, day.onDays].filter(Boolean).join(" "), lead: time.lead, sub };
}

export type Rhythm = "constant" | "daily" | "weekly" | "rare" | "once";

export function cronRhythm(fields: CronFields): Rhythm {
  if (fields.monthDays.length !== 31 || fields.months.length !== 12) return "rare";
  const repeating = timeWords(fields)?.repeats ?? fields.hours.length * fields.minutes.length > 6;
  if (repeating) return "constant";
  return fields.weekdays.length >= 5 ? "daily" : "weekly";
}

export function intervalRhythm(everyMs: number): Rhythm {
  const day = 86_400_000;
  if (everyMs < day) return "constant";
  if (everyMs <= day) return "daily";
  return everyMs <= 7 * day ? "weekly" : "rare";
}
