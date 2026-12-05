import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { fieldStep, parseCron, WEEKDAYS } from "./cron-expression";
import {
  browserTimezone,
  clockLabel,
  dayLabel,
  describeSchedule,
  isTimezone,
  scheduleFires,
  scheduleZone,
  type CronSchedule,
} from "./cron-format";
import { fieldSelect } from "./ui";

type ScheduleMode = "days" | "every" | "once" | "custom";
type EveryUnit = "minutes" | "hours";

export interface ScheduleDraft {
  mode: ScheduleMode;
  days: number[];
  time: string;
  every: number;
  unit: EveryUnit;
  minute: number;
  onceAt: string;
  expression: string;
  timezone: string;
}

const MODES: Array<{ value: ScheduleMode; label: string }> = [
  { value: "days", label: "On days" },
  { value: "every", label: "Repeating" },
  { value: "once", label: "Once" },
  { value: "custom", label: "Custom" },
];

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WORKDAYS = [1, 2, 3, 4, 5];
const two = (n: number): string => String(n).padStart(2, "0");

function localDateTime(ms: number): string {
  const at = new Date(ms);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

function cronDraft(expression: string): Partial<ScheduleDraft> {
  const fields = parseCron(expression);
  if (!fields || fields.monthDays.length !== 31 || fields.months.length !== 12) return { mode: "custom" };
  const oneMinute = fields.minutes.length === 1;
  if (oneMinute && fields.hours.length === 1)
    return { mode: "days", days: fields.weekdays, time: `${two(fields.hours[0]!)}:${two(fields.minutes[0]!)}` };
  if (fields.weekdays.length !== 7) return { mode: "custom" };
  const hourStep = fieldStep(fields.hours, 24);
  if (oneMinute && hourStep) return { mode: "every", every: hourStep, unit: "hours", minute: fields.minutes[0]! };
  const minuteStep = fieldStep(fields.minutes, 60);
  if (minuteStep && fields.hours.length === 24) return { mode: "every", every: minuteStep, unit: "minutes" };
  return { mode: "custom" };
}

function intervalDraft(everyMs: number): Partial<ScheduleDraft> {
  const hours = everyMs / 3_600_000;
  if (Number.isInteger(hours)) return { mode: "every", every: hours, unit: "hours" };
  return { mode: "every", every: Math.max(1, Math.round(everyMs / 60_000)), unit: "minutes" };
}

export function draftFromSchedule(schedule: CronSchedule, nextFireAt?: number): ScheduleDraft {
  const base: ScheduleDraft = {
    mode: "days",
    days: ALL_DAYS,
    time: "09:00",
    every: 1,
    unit: "hours",
    minute: 0,
    onceAt: localDateTime(nextFireAt ?? schedule.firstFireAt ?? Date.now() + 3_600_000),
    expression: schedule.cron?.trim() ?? "0 9 * * *",
    timezone: schedule.timezone?.trim() || browserTimezone() || "UTC",
  };
  if (schedule.cron) return { ...base, ...cronDraft(schedule.cron) };
  if (schedule.everyMs != null) return { ...base, ...intervalDraft(schedule.everyMs) };
  return { ...base, mode: "once" };
}

function dayField(days: number[]): string {
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length === 7) return "*";
  return sorted.join(",") === WORKDAYS.join(",") ? "1-5" : sorted.join(",");
}

const whole = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;

function draftProblem(draft: ScheduleDraft, now: number): string {
  if (draft.mode === "once") {
    const at = new Date(draft.onceAt).getTime();
    if (Number.isNaN(at)) return "Pick a date and time.";
    return at > now ? "" : "Pick a time that hasn't passed yet.";
  }
  if (draft.mode === "days") {
    const [hour, minute] = draft.time.split(":").map(Number);
    if (!draft.days.length) return "Pick at least one day.";
    if (!whole(hour ?? Number.NaN, 0, 23) || !whole(minute ?? Number.NaN, 0, 59)) return "Pick a time of day.";
  }
  if (draft.mode === "every") {
    if (!whole(draft.every, 1, 999)) return `Enter a whole number of ${draft.unit}.`;
    if (draft.unit === "hours" && 24 % draft.every === 0 && !whole(draft.minute, 0, 59))
      return "The minute runs from 0 to 59.";
  }
  if (draft.mode === "custom" && draft.expression.split(" ").filter(Boolean).length !== 5)
    return "A cron expression has five fields.";
  return isTimezone(draft.timezone) ? "" : "That timezone isn't recognized.";
}

function scheduleFromDraft(draft: ScheduleDraft): CronSchedule {
  const timezone = draft.timezone;
  if (draft.mode === "days") {
    const [hour, minute] = draft.time.split(":").map(Number);
    return { cron: `${minute} ${hour} * * ${dayField(draft.days)}`, timezone };
  }
  if (draft.mode === "every") {
    const star = draft.every === 1 ? "*" : `*/${draft.every}`;
    if (draft.unit === "minutes")
      return 60 % draft.every === 0 ? { cron: `${star} * * * *`, timezone } : { everyMs: draft.every * 60_000 };
    return 24 % draft.every === 0
      ? { cron: `${draft.minute} ${star} * * *`, timezone }
      : { everyMs: draft.every * 3_600_000 };
  }
  if (draft.mode === "once") return { firstFireAt: new Date(draft.onceAt).getTime() };
  return { cron: draft.expression.split(" ").filter(Boolean).join(" "), timezone };
}

function timezoneOptions(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  return intl.supportedValuesOf?.("timeZone") ?? [];
}

interface SchedulePickerHooks {
  change: (patch: Partial<ScheduleDraft>) => void;
  save: (schedule: CronSchedule) => void;
  cancel: () => void;
}

function daysFields(draft: ScheduleDraft, hooks: SchedulePickerHooks): TemplateResult {
  const toggle = (day: number) =>
    hooks.change({ days: draft.days.includes(day) ? draft.days.filter((d) => d !== day) : [...draft.days, day] });
  const shortcut = (label: string, days: number[]) =>
    html`<button
      type="button"
      class="cron-idea"
      aria-pressed=${dayField(draft.days) === dayField(days) ? "true" : "false"}
      @click=${() => hooks.change({ days })}
    >
      ${label}
    </button>`;
  return html`<div class="cron-days" role="group" aria-label="Days of the week">
      ${[1, 2, 3, 4, 5, 6, 0].map(
        (day) =>
          html`<button
            type="button"
            class="cron-day"
            aria-pressed=${draft.days.includes(day) ? "true" : "false"}
            aria-label=${WEEKDAYS[day]!}
            @click=${() => toggle(day)}
          >
            ${WEEKDAYS[day]!.slice(0, 2)}
          </button>`,
      )}
      <span class="cron-day-shortcuts">${shortcut("Every day", ALL_DAYS)}${shortcut("Weekdays", WORKDAYS)}</span>
    </div>
    <label class="cron-field"
      >at<input
        type="time"
        aria-label="Time"
        .value=${live(draft.time)}
        @change=${(e: Event) => hooks.change({ time: (e.currentTarget as HTMLInputElement).value })}
    /></label>`;
}

function everyFields(draft: ScheduleDraft, hooks: SchedulePickerHooks): TemplateResult {
  const number = (label: string, value: number, min: number, max: number, set: (n: number) => void) =>
    html`<input
      type="number"
      min=${min}
      max=${max}
      aria-label=${label}
      .value=${String(value)}
      @input=${(e: Event) => {
        const text = (e.currentTarget as HTMLInputElement).value;
        set(text === "" ? Number.NaN : Number(text));
      }}
    />`;
  return html`<label class="cron-field"
      >Every${number("How often", draft.every, 1, 999, (every) => hooks.change({ every }))}</label
    >
    ${fieldSelect({
      compact: true,
      ariaLabel: "Unit",
      value: draft.unit,
      onChange: (unit) => hooks.change({ unit: unit as EveryUnit }),
      options: (["minutes", "hours"] as const).map(
        (unit) => html`<option value=${unit} ?selected=${draft.unit === unit}>${unit}</option>`,
      ),
    })}
    ${
      draft.unit === "hours" && 24 % draft.every === 0
        ? html`<label class="cron-field"
            >at
            minute${number("Minute past the hour", draft.minute, 0, 59, (minute) => hooks.change({ minute }))}</label
          >`
        : nothing
    }`;
}

function modeFields(draft: ScheduleDraft, hooks: SchedulePickerHooks): TemplateResult {
  if (draft.mode === "days") return daysFields(draft, hooks);
  if (draft.mode === "every") return everyFields(draft, hooks);
  if (draft.mode === "once")
    return html`<label class="cron-field"
      >On<input
        type="datetime-local"
        aria-label="Date and time"
        .value=${live(draft.onceAt)}
        @change=${(e: Event) => hooks.change({ onceAt: (e.currentTarget as HTMLInputElement).value })}
    /></label>`;
  return html`<label class="cron-field cron-expression"
    ><input
      class="mono"
      aria-label="Cron expression"
      .value=${live(draft.expression)}
      placeholder="0 9 * * 1-5"
      @input=${(e: Event) => hooks.change({ expression: (e.currentTarget as HTMLInputElement).value })}
    /><span class="hint">minute · hour · day of month · month · day of week</span></label
  >`;
}

function previewTpl(schedule: CronSchedule, now: number): TemplateResult {
  const runs = scheduleFires(schedule, now, { count: 3 });
  const zone = scheduleZone(schedule);
  return html`<div class="cron-preview">
    <strong>${describeSchedule(schedule)}</strong>
    ${
      runs.length
        ? html`<ol class="cron-preview-runs" aria-label="Next runs">
            ${runs.map((at) => html`<li>${dayLabel(at, now, zone)} ${clockLabel(at, zone)}</li>`)}
          </ol>`
        : nothing
    }
  </div>`;
}

function modeTabs(draft: ScheduleDraft, hooks: SchedulePickerHooks): TemplateResult {
  const move = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = MODES.findIndex((mode) => mode.value === draft.mode);
    hooks.change({ mode: MODES[(index + step + MODES.length) % MODES.length]!.value });
    const group = event.currentTarget as HTMLElement;
    queueMicrotask(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return html`<div class="cron-segments" role="radiogroup" aria-label="How it repeats" @keydown=${move}>
    ${MODES.map(
      (mode) =>
        html`<button
          type="button"
          role="radio"
          aria-checked=${draft.mode === mode.value ? "true" : "false"}
          tabindex=${draft.mode === mode.value ? "0" : "-1"}
          data-autofocus=${draft.mode === mode.value ? "schedule" : nothing}
          @click=${() => hooks.change({ mode: mode.value })}
        >
          ${mode.label}
        </button>`,
    )}
  </div>`;
}

export function schedulePicker(draft: ScheduleDraft, hooks: SchedulePickerHooks, now = Date.now()): TemplateResult {
  const problem = draftProblem(draft, now);
  const schedule = problem ? null : scheduleFromDraft(draft);
  return html`<form
    class="cron-schedule-form"
    @submit=${(e: SubmitEvent) => {
      e.preventDefault();
      if (schedule) hooks.save(schedule);
    }}
    @keydown=${(e: KeyboardEvent) => e.key === "Escape" && hooks.cancel()}
  >
    ${modeTabs(draft, hooks)}
    <div class="cron-schedule-fields">${modeFields(draft, hooks)}</div>
    ${
      draft.mode === "once" || (draft.mode === "every" && schedule && !schedule.cron)
        ? nothing
        : html`<label class="cron-field cron-timezone"
            >in<input
              list="cron-timezones"
              aria-label="Timezone"
              .value=${live(draft.timezone)}
              @change=${(e: Event) => hooks.change({ timezone: (e.currentTarget as HTMLInputElement).value.trim() })}
            /><datalist id="cron-timezones">
              ${timezoneOptions().map((tz) => html`<option value=${tz}></option>`)}
            </datalist></label
          >`
    }
    ${schedule ? previewTpl(schedule, now) : html`<div class="cron-preview invalid" role="alert">${problem}</div>`}
    <div class="trigger-card-actions">
      <button class="btn" type="button" @click=${() => hooks.cancel()}>Cancel</button>
      <button class="btn primary" type="submit" ?disabled=${!schedule}>Save</button>
    </div>
  </form>`;
}
