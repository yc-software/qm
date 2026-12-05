import { html, nothing, svg, type TemplateResult } from "lit";
import "./trigger-list.css";
import { live } from "lit/directives/live.js";
import { Archive, ChevronRight, Play, Plus, RotateCcw, Search, Sparkles } from "lucide";
import { parseCron, type Rhythm } from "./cron-expression";
import { dayRibbon, planDay } from "./cron-day-ribbon";
import { cronDeleteDialog } from "./cron-detail";
import {
  clockLabel,
  countdown,
  cronNextFire,
  cronRunSummaryTitle,
  dayLabel,
  describeSchedule,
  foreignZoneLabel,
  scheduleRhythm,
  scheduleWords,
  scheduleZone,
} from "./cron-format";
import {
  clipWords,
  cronText,
  cronTitle,
  isPersonalScope,
  isShareInvite,
  runTone,
  scopeChipName,
  type CronView,
} from "./cron-model";
import { friendlyPrincipal } from "./app-view";
import { scopeChip } from "./contexts";
import { icon } from "./icons";
import { tip } from "./tooltip";
import { triggerSwitch, triggerTabs, type TriggerKind } from "./trigger-ui";
import { avatarTpl, brandName } from "./ui";

export interface CronEntry {
  cron: CronView;
  mine: boolean;
}

interface CronIndexModel {
  now: number;
  entries: CronEntry[];
  total: number;
  search: string;
  loading: boolean;
  loadError: string;
  notice: string;
  composer: { open: boolean; text: string };
  showArchived: boolean;
  scoped: boolean;
  declining: CronView | null;
}

export interface CronIndexHooks {
  href: (cron: CronView) => string;
  open: (cron: CronView, event: MouseEvent) => void;
  go: (view: TriggerKind) => void;
  search: (value: string) => void;
  toggle: (cron: CronView) => void;
  runNow: (cron: CronView) => void;
  archive: (cron: CronView, archived: boolean) => void;
  decline: (cron: CronView | null) => void;
  remove: (cron: CronView) => void;
  composer: (patch: Partial<CronIndexModel["composer"]>) => void;
  schedule: (text: string) => void;
  showArchived: (show: boolean) => void;
}

const RHYTHMS: Array<{ rhythm: Rhythm; label: string }> = [
  { rhythm: "constant", label: "Around the clock" },
  { rhythm: "daily", label: "Daily" },
  { rhythm: "weekly", label: "Weekly" },
  { rhythm: "rare", label: "Now and then" },
  { rhythm: "once", label: "One-time" },
];

const IDEAS: Array<{ label: string; text: string }> = [
  { label: "Morning inbox digest", text: "Every weekday at 9am, summarize my unread email and DM me the highlights." },
  {
    label: "Friday wrap-up",
    text: "Every Friday at 4pm, write up what I shipped this week from my merged pull requests.",
  },
  { label: "One-time reminder", text: "Tomorrow at 10am, remind me to send the follow-up email." },
  { label: "Keep watch", text: "Every hour, check our status page and tell me only if something is down." },
];

export function canManageCron(cron: CronView, mine: boolean): boolean {
  return cron.permission ? cron.permission === "manage" : mine;
}

const enabledState = (cron: CronView): string => (cron.enabled ? "on" : "paused");

function rhythmOrder(cron: CronView, rhythm: Rhythm): number {
  const next = cronNextFire(cron) ?? Number.MAX_SAFE_INTEGER;
  const fields = cron.schedule.cron ? parseCron(cron.schedule.cron) : null;
  if (rhythm === "constant")
    return fields ? 86_400_000 / (fields.hours.length * fields.minutes.length) : (cron.schedule.everyMs ?? next);
  if (!fields || rhythm === "once" || rhythm === "rare") return next;
  const clock = fields.hours[0]! * 60 + fields.minutes[0]!;
  return rhythm === "weekly" ? ((fields.weekdays[0]! + 6) % 7) * 1440 + clock : clock;
}

function nextLabel(cron: CronView, now: number): string {
  if (cron.archived) return "Archived";
  if (!cron.enabled) return "Paused";
  if (cron.recentRuns?.at(-1)?.status === "running") return "Running";
  const next = cronNextFire(cron);
  if (next == null) return "";
  const zone = scheduleZone(cron.schedule);
  const day = dayLabel(next, now, zone);
  return countdown(next, now) || (next - now < 7 * 86_400_000 ? `${day} ${clockLabel(next, zone)}` : day);
}

const PULSE_SLOTS = 8;

function pulseTpl(cron: CronView): TemplateResult {
  if (!cron.recentRuns) return html`<span class="cron-pulse"></span>`;
  const runs = cron.recentRuns.slice(-PULSE_SLOTS);
  const blanks = Array.from({ length: PULSE_SLOTS - runs.length }, () => html`<i data-tone="none"></i>`);
  if (!runs.length) return html`<span class="cron-pulse" role="img" aria-label="No runs yet">${blanks}</span>`;
  const failed = runs.filter((run) => runTone(run.status) === "bad").length;
  const summary = failed
    ? `${failed} of the last ${runs.length} runs failed`
    : `Last ${runs.length === 1 ? "run" : `${runs.length} runs`} went fine`;
  return html`<span class="cron-pulse" role="img" aria-label=${summary} ${tip(summary)}
    >${blanks}${runs.map((run) => html`<i data-tone=${runTone(run.status)}></i>`)}</span
  >`;
}

function whenTpl(cron: CronView, rhythm: Rhythm, now: number): TemplateResult {
  const next = cronNextFire(cron);
  const words = scheduleWords(cron.schedule, now);
  const once = rhythm === "once" && next != null;
  const lead = once ? clockLabel(next) : words.lead;
  const sub = once ? dayLabel(next, now) : [words.sub, foreignZoneLabel(cron.schedule)].filter(Boolean).join(" · ");
  return html`<span class="cron-row-when" ${tip(describeSchedule(cron.schedule))}>
    <span class="cron-row-lead">${lead}</span>${sub ? html`<span class="cron-row-sub">${sub}</span>` : nothing}
  </span>`;
}

function rowTpl({ cron, mine }: CronEntry, rhythm: Rhythm, model: CronIndexModel, hooks: CronIndexHooks) {
  const manageable = canManageCron(cron, mine);
  const state = cron.archived ? "archived" : enabledState(cron);
  const failed = runTone(cron.recentRuns?.at(-1)?.status) === "bad";
  const snippet = cron.title?.trim() ? clipWords(cronText(cron), 120) : "";
  const title = cronTitle(cron);
  return html`<div class="cron-row" data-cron=${cron.id} data-state=${state}>
    <a class="cron-row-main" href=${hooks.href(cron)} @click=${(event: MouseEvent) => hooks.open(cron, event)}>
      ${whenTpl(cron, rhythm, model.now)}
      <span class="cron-row-what">
        <span class="cron-row-title"
          ><span dir="auto">${title}</span
          >${failed ? html`<span class="cron-flag">Last run failed</span>` : nothing}</span
        >
        <span class="cron-row-snippet">
          ${mine ? nothing : html`<span class="cron-row-owner">${avatarTpl({ key: cron.owner, name: friendlyPrincipal(cron.owner) })}${friendlyPrincipal(cron.owner)}</span>`}
          ${isPersonalScope(cron) ? nothing : scopeChip(cron.ownerScopeId, scopeChipName(cron))}
          ${snippet ? html`<span dir="auto">${snippet}</span>` : nothing}
        </span>
      </span>
      ${pulseTpl(cron)}
      <span class="cron-row-next" ${tip(cronRunSummaryTitle(cron))}>${nextLabel(cron, model.now)}</span>
    </a>
    ${rowTail(cron, manageable, hooks)}
  </div>`;
}

function rowTail(cron: CronView, manageable: boolean, hooks: CronIndexHooks): TemplateResult {
  const action = (label: string, glyph: Parameters<typeof icon>[0], run: () => void) =>
    html`<button class="icon-btn subtle compact" type="button" aria-label=${label} ${tip(label)} @click=${run}>
      ${icon(glyph, 14)}
    </button>`;
  if (!manageable) return html`<span class="cron-row-tail cron-row-readonly">View only</span>`;
  if (cron.archived)
    return html`<span class="cron-row-tail"
      ><span class="cron-row-actions">${action("Unarchive", RotateCcw, () => hooks.archive(cron, false))}</span></span
    >`;
  return html`<span class="cron-row-tail">
    <span class="cron-row-actions">
      ${cron.enabled ? action("Run now", Play, () => hooks.runNow(cron)) : nothing}
      ${action("Archive", Archive, () => hooks.archive(cron, true))}
    </span>
    ${triggerSwitch({
      on: cron.enabled,
      label: `${cronTitle(cron)}: ${cron.enabled ? "on" : "paused"}`,
      hint: cron.enabled ? "Pause" : "Turn on",
      toggle: () => hooks.toggle(cron),
    })}
  </span>`;
}

function groupTpl(label: string, rows: TemplateResult[]): TemplateResult | typeof nothing {
  if (!rows.length) return nothing;
  return html`<section class="cron-group" aria-label=${label}>
    <h2 class="cron-group-label">${label}<span>${rows.length}</span></h2>
    <div class="cron-rows">${rows}</div>
  </section>`;
}

function inviteTpl({ cron }: CronEntry, hooks: CronIndexHooks): TemplateResult {
  const from = cron.sharedBy ? friendlyPrincipal(cron.sharedBy) : "A teammate";
  return html`<div class="cron-invite" data-cron=${cron.id}>
    ${avatarTpl({ key: cron.sharedBy ?? cron.id, name: from })}
    <span class="cron-invite-text">
      <span
        ><strong>${from}</strong> shared
        <a href=${hooks.href(cron)} @click=${(event: MouseEvent) => hooks.open(cron, event)}
          ><bdi>${cronTitle(cron)}</bdi></a
        >
        with you</span
      >
      <span class="cron-invite-sub">${describeSchedule(cron.schedule)}. It runs as you once you turn it on.</span>
    </span>
    <button class="btn" type="button" @click=${() => hooks.decline(cron)}>Decline</button>
    <button class="btn primary" type="button" @click=${() => hooks.toggle(cron)}>Turn on</button>
  </div>`;
}

function composerTpl(model: CronIndexModel, hooks: CronIndexHooks, dismissable: boolean): TemplateResult {
  const submit = (form: HTMLFormElement) => {
    const text = model.composer.text.trim();
    if (text) hooks.schedule(text);
    else form.querySelector("textarea")?.focus();
  };
  return html`<form
    class="cron-composer"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      submit(event.currentTarget as HTMLFormElement);
    }}
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === "Escape" && dismissable) hooks.composer({ open: false });
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit(event.currentTarget as HTMLFormElement);
    }}
  >
    <label class="cron-composer-field">
      ${icon(Sparkles, 16)}
      <textarea
        name="text"
        rows="2"
        aria-label="What should happen, and when?"
        placeholder="Say what should happen and when. “Every weekday at 9am, summarize my unread email.”"
        data-autofocus="composer"
        .value=${live(model.composer.text)}
        @input=${(event: Event) => hooks.composer({ text: (event.currentTarget as HTMLTextAreaElement).value })}
      ></textarea>
    </label>
    <div class="cron-composer-foot">
      <span class="cron-ideas">
        ${IDEAS.map(
          (idea) =>
            html`<button type="button" class="cron-idea" @click=${() => hooks.composer({ text: idea.text })}>
              ${idea.label}
            </button>`,
        )}
      </span>
      ${
        dismissable
          ? html`<button class="btn" type="button" @click=${() => hooks.composer({ open: false })}>Cancel</button>`
          : nothing
      }
      <button class="btn primary" type="submit">Ask ${brandName()} to set it up</button>
    </div>
  </form>`;
}

function clockFace(now: number): TemplateResult {
  const time = new Date(now);
  const minute = time.getMinutes() * 6;
  const hour = (time.getHours() % 12) * 30 + time.getMinutes() / 2;
  return html`<svg class="cron-clock" viewBox="0 0 64 64" aria-hidden="true">
    <circle cx="32" cy="32" r="29"></circle>
    ${[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map(
      (angle) =>
        svg`<line class="tick" x1="32" y1="6.5" x2="32" y2=${angle % 90 ? 9 : 11} transform=${`rotate(${angle} 32 32)`}></line>`,
    )}
    <line class="hand hour" x1="32" y1="32" x2="32" y2="17" transform=${`rotate(${hour} 32 32)`}></line>
    <line class="hand minute" x1="32" y1="32" x2="32" y2="10.5" transform=${`rotate(${minute} 32 32)`}></line>
    <circle class="pin" cx="32" cy="32" r="2"></circle>
  </svg>`;
}

function emptyTpl(model: CronIndexModel, hooks: CronIndexHooks): TemplateResult {
  if (model.loadError) return html`<div class="empty compact">${model.loadError}</div>`;
  if (model.loading)
    return html`<div class="cron-rows cron-skeleton" aria-label="Loading scheduled tasks">
      ${[0, 1, 2, 3].map(() => html`<div class="cron-row"><span></span><span></span><span></span></div>`)}
    </div>`;
  if (model.total) return html`<div class="empty compact">Nothing scheduled matches.</div>`;
  return html`<div class="cron-blank">
    ${clockFace(model.now)}
    <h2>Nothing on the clock yet</h2>
    <p>Tell ${brandName()} what to do and when. It sets up the schedule and reports back each time it runs.</p>
    ${model.scoped ? nothing : composerTpl(model, hooks, false)}
  </div>`;
}

function setLit(root: HTMLElement, id: string | null): void {
  if ((root.dataset.lit ?? null) === id) return;
  root.querySelectorAll("[data-lit]").forEach((el) => el !== root && el.removeAttribute("data-lit"));
  if (id === null) delete root.dataset.lit;
  else root.dataset.lit = id;
  if (id) root.querySelectorAll(`[data-cron=${JSON.stringify(id)}]`).forEach((el) => el.setAttribute("data-lit", ""));
}

function listTpl(model: CronIndexModel, hooks: CronIndexHooks): TemplateResult {
  const current = model.entries.filter(({ cron }) => !cron.archived);
  const invites = current.filter(({ cron }) => isShareInvite(cron));
  const active = current.filter(({ cron }) => cron.enabled);
  const paused = current.filter(({ cron }) => !cron.enabled && !isShareInvite(cron));
  const archived = model.entries.filter(({ cron }) => cron.archived);
  const byTitle = (a: CronEntry, b: CronEntry) => cronTitle(a.cron).localeCompare(cronTitle(b.cron));
  const groups = RHYTHMS.map(({ rhythm, label }) =>
    groupTpl(
      label,
      active
        .filter(({ cron }) => scheduleRhythm(cron.schedule) === rhythm)
        .sort((a, b) => rhythmOrder(a.cron, rhythm) - rhythmOrder(b.cron, rhythm) || byTitle(a, b))
        .map((entry) => rowTpl(entry, rhythm, model, hooks)),
    ),
  );
  const row = (entry: CronEntry) => rowTpl(entry, scheduleRhythm(entry.cron.schedule), model, hooks);
  return html`
    ${
      active.length
        ? dayRibbon(
            planDay(
              active.map(({ cron }) => cron),
              model.now,
            ),
            hooks,
          )
        : nothing
    }
    ${invites.map((entry) => inviteTpl(entry, hooks))} ${groups} ${groupTpl("Paused", paused.sort(byTitle).map(row))}
    ${
      archived.length
        ? html`<section class="cron-group cron-archive" aria-label="Archived">
            <button
              class="cron-group-label cron-archive-toggle"
              type="button"
              aria-expanded=${model.showArchived ? "true" : "false"}
              @click=${() => hooks.showArchived(!model.showArchived)}
            >
              ${icon(ChevronRight, 13)}Archived<span>${archived.length}</span>
            </button>
            ${model.showArchived ? html`<div class="cron-rows">${archived.sort(byTitle).map(row)}</div>` : nothing}
          </section>`
        : nothing
    }
  `;
}

export function cronIndexTpl(model: CronIndexModel, hooks: CronIndexHooks): TemplateResult {
  const creating = model.composer.open && model.total > 0;
  return html`<div
    class="trigger-page cron-index"
    @mouseover=${(event: MouseEvent) =>
      setLit(
        event.currentTarget as HTMLElement,
        (event.target as HTMLElement).closest<HTMLElement>("[data-cron]")?.dataset.cron ?? null,
      )}
    @mouseleave=${(event: MouseEvent) => setLit(event.currentTarget as HTMLElement, null)}
  >
    <div class="trigger-page-head">
      ${model.scoped ? html`<h1 class="pane-title">Scheduled tasks</h1>` : triggerTabs("crons", hooks.go)}
      ${
        model.total && !creating
          ? html`<button class="btn primary" type="button" @click=${() => hooks.composer({ open: true })}>
              ${icon(Plus, 15)}<span>New task</span>
            </button>`
          : nothing
      }
    </div>
    ${creating ? composerTpl(model, hooks, true) : nothing}
    ${model.notice ? html`<div class="action-notice">${model.notice}</div>` : nothing}
    ${
      model.total && !creating
        ? html`<label class="list-search trigger-search">
            ${icon(Search, 16)}
            <input
              type="search"
              aria-label="Search scheduled tasks"
              placeholder="Search scheduled tasks"
              .value=${live(model.search)}
              @input=${(event: Event) => hooks.search((event.currentTarget as HTMLInputElement).value)}
            />
          </label>`
        : nothing
    }
    ${model.entries.length ? listTpl(model, hooks) : emptyTpl(model, hooks)}
    ${
      model.declining
        ? cronDeleteDialog(
            model.declining,
            () => hooks.decline(null),
            () => hooks.remove(model.declining!),
          )
        : nothing
    }
  </div>`;
}
