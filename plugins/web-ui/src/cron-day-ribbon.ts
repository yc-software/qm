import { html, nothing, type TemplateResult } from "lit";
import {
  clockLabel,
  cronNextFire,
  describeSchedule,
  scheduleFires,
  scheduleRhythm,
  startOfLocalDay,
} from "./cron-format";
import { cronTitle, runDurationLabel, runTone, type CronView, type RunTone } from "./cron-model";
import { tip } from "./tooltip";

const DAY_MS = 86_400_000;
const COLUMNS = 48;
const STACK_LIMIT = 4;
const LANE_LIMIT = 4;
const LANE_TICKS = 144;
const AXIS_HOURS = [0, 3, 6, 9, 12, 15, 18, 21];

interface DayMark {
  cron: CronView;
  at: number;
  tone: RunTone | "planned" | "past";
  detail: string;
}

interface DayLane {
  cron: CronView;
  ticks: number[] | null;
}

interface DayPlan {
  start: number;
  now: number;
  marks: DayMark[];
  lanes: DayLane[];
  running: CronView[];
}

type CronLink = { href: (cron: CronView) => string; open: (cron: CronView, event: MouseEvent) => void };

function pastMarks(cron: CronView, start: number, now: number): DayMark[] {
  if (!cron.recentRuns)
    return scheduleFires(cron.schedule, start, { until: now, count: COLUMNS }).map((at) => ({
      cron,
      at,
      tone: "past",
      detail: "",
    }));
  return cron.recentRuns
    .filter((run) => run.firedAt >= start && run.firedAt <= now)
    .map((run) => {
      const tone = runTone(run.status);
      const words = { ok: "done in", bad: "failed after", busy: "running for", wait: "waiting for" }[tone];
      return { cron, at: run.firedAt, tone, detail: `${words} ${runDurationLabel(run, now)}` };
    });
}

function laneFor(cron: CronView, start: number, next: number | null): DayLane {
  const every = cron.schedule.everyMs;
  const origin = next ?? start;
  const anchor = every ? origin - Math.ceil((origin - start) / every) * every : undefined;
  const ticks = scheduleFires(cron.schedule, start, { until: start + DAY_MS, count: LANE_TICKS + 1, anchor });
  return { cron, ticks: ticks.length > LANE_TICKS ? null : ticks };
}

export function planDay(crons: CronView[], now: number): DayPlan {
  const start = startOfLocalDay(now);
  const plan: DayPlan = { start, now, marks: [], lanes: [], running: [] };
  for (const cron of crons) {
    if (!cron.enabled || cron.archived) continue;
    if (cron.recentRuns?.at(-1)?.status === "running") plan.running.push(cron);
    const next = cronNextFire(cron);
    if (scheduleRhythm(cron.schedule) === "constant") {
      plan.lanes.push(laneFor(cron, start, next));
      continue;
    }
    plan.marks.push(...pastMarks(cron, start, now));
    if (!cron.schedule.cron && next == null) continue;
    const planned = scheduleFires(cron.schedule, now, { until: start + DAY_MS, count: COLUMNS, anchor: next ?? now });
    plan.marks.push(...planned.map((at): DayMark => ({ cron, at, tone: "planned", detail: "" })));
  }
  plan.marks.sort((a, b) => a.at - b.at);
  plan.lanes.sort((a, b) => (b.ticks?.length ?? LANE_TICKS + 1) - (a.ticks?.length ?? LANE_TICKS + 1));
  return plan;
}

function percent(at: number, start: number): string {
  return `${Math.min(100, Math.max(0, ((at - start) / DAY_MS) * 100)).toFixed(3)}%`;
}

function markTip(mark: DayMark): string {
  return [clockLabel(mark.at), cronTitle(mark.cron), mark.detail].filter(Boolean).join(" · ");
}

function columnsTpl(plan: DayPlan, link: CronLink) {
  const columns = new Map<number, DayMark[]>();
  for (const mark of plan.marks) {
    const index = Math.min(COLUMNS - 1, Math.floor(((mark.at - plan.start) / DAY_MS) * COLUMNS));
    columns.set(index, [...(columns.get(index) ?? []), mark]);
  }
  return [...columns].map(([index, marks]) => {
    const shown = marks.length > STACK_LIMIT ? marks.slice(0, STACK_LIMIT - 1) : marks;
    return html`<div class="day-column" style=${`left:${(((index + 0.5) / COLUMNS) * 100).toFixed(3)}%`}>
      ${shown.map(
        (mark) =>
          html`<a
            class="day-mark"
            data-tone=${mark.tone}
            data-cron=${mark.cron.id}
            href=${link.href(mark.cron)}
            aria-label=${markTip(mark)}
            ${tip(markTip(mark))}
            @click=${(event: MouseEvent) => link.open(mark.cron, event)}
          ></a>`,
      )}
      ${marks.length > shown.length ? html`<span class="day-more">+${marks.length - shown.length}</span>` : nothing}
    </div>`;
  });
}

function lanesTpl(plan: DayPlan, link: CronLink): TemplateResult | typeof nothing {
  if (!plan.lanes.length) return nothing;
  const hidden = plan.lanes.length - LANE_LIMIT;
  return html`<div class="day-lanes">
    ${plan.lanes.slice(0, LANE_LIMIT).map(({ cron, ticks }) => {
      const label = `${cronTitle(cron)} · ${describeSchedule(cron.schedule)}`;
      return html`<a
        class="day-lane ${ticks ? "" : "solid"}"
        data-cron=${cron.id}
        href=${link.href(cron)}
        aria-label=${label}
        ${tip(label)}
        @click=${(event: MouseEvent) => link.open(cron, event)}
        >${(ticks ?? []).map((at) => html`<i style=${`left:${percent(at, plan.start)}`}></i>`)}</a
      >`;
    })}
    ${hidden > 0 ? html`<span class="day-lanes-more">and ${hidden} more around the clock</span>` : nothing}
  </div>`;
}

function summaryTpl(plan: DayPlan, link: CronLink): TemplateResult {
  if (plan.running.length) {
    const first = plan.running[0]!;
    return html`<span class="day-ribbon-summary running"
      ><span class="day-pulse" aria-hidden="true"></span>Running now
      <a href=${link.href(first)} data-cron=${first.id} @click=${(event: MouseEvent) => link.open(first, event)}
        ><bdi>${cronTitle(first)}</bdi></a
      >${plan.running.length > 1 ? ` and ${plan.running.length - 1} more` : ""}</span
    >`;
  }
  const planned = plan.marks.filter((mark) => mark.tone === "planned").length;
  const done = plan.marks.length - planned;
  const lanes = plan.lanes.length;
  const parts = [
    done || planned ? `${done} done, ${planned} to go` : "",
    lanes ? `${lanes} around the clock` : "",
  ].filter(Boolean);
  return html`<span class="day-ribbon-summary">${parts.join(" · ")}</span>`;
}

export function dayRibbon(plan: DayPlan, link: CronLink): TemplateResult {
  const today = new Date(plan.now).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  return html`<section class="day-ribbon" aria-label="Today's runs" style=${`--now:${percent(plan.now, plan.start)}`}>
    <header class="day-ribbon-head">
      <span class="day-ribbon-date"><strong>Today</strong>${today}</span>
      ${summaryTpl(plan, link)}
    </header>
    <div class="day-ribbon-track">
      <div class="day-ribbon-elapsed"></div>
      ${AXIS_HOURS.map((hour) => html`<span class="day-tick" style=${`left:${(hour / 24) * 100}%`}></span>`)}
      ${columnsTpl(plan, link)}
      <div class="day-ribbon-now"><span>${clockLabel(plan.now)}</span></div>
    </div>
    ${lanesTpl(plan, link)}
    <div class="day-ribbon-axis" aria-hidden="true">
      ${AXIS_HOURS.map(
        (hour) =>
          html`<span style=${`left:${(hour / 24) * 100}%`}
            >${new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: "numeric" })}</span
          >`,
      )}
    </div>
  </section>`;
}
