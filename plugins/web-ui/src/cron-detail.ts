import { html, nothing, type TemplateResult } from "lit";
import "./trigger-detail.css";
import { Archive, Ellipsis, ExternalLink, Play, Plus, RotateCcw, Sparkles, Trash2 } from "lucide";
import { friendlyPrincipal } from "./app-view";
import { scopeChip } from "./contexts";
import { cronDeliveryList } from "./cron-delivery";
import {
  clockLabel,
  countdown,
  cronNextFire,
  dayLabel,
  describeSchedule,
  scheduleFires,
  scheduleZone,
  timezoneLabel,
  type CronSchedule,
} from "./cron-format";
import {
  cronScopeLabel,
  cronText,
  cronTitle,
  isPersonalScope,
  isShareInvite,
  runDurationLabel,
  runTone,
  runWord,
  scopeChipName,
  type CronRunView,
  type CronView,
} from "./cron-model";
import { schedulePicker, type ScheduleDraft } from "./cron-schedule-picker";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { trapDialogFocus } from "./dialog-focus";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { shareButton } from "./share-dialog";
import { tip } from "./tooltip";
import { copyField, factCard, instructionsCard, triggerSection, triggerSwitch, triggerTitle } from "./trigger-ui";
import { brandName, closeFormMenus, toggleFormMenu } from "./ui";

export type CronEditField = "title" | "task" | "schedule";

interface CronDetailModel {
  now: number;
  cron: CronView;
  mine: boolean;
  manageable: boolean;
  runs: CronRunView[] | null;
  shares: Array<{ scope: string; permission: "read" | "write" }>;
  notice: string;
  edit: CronEditField | null;
  draft: ScheduleDraft | null;
  confirmingDelete: boolean;
}

export interface CronDetailHooks {
  back: () => void;
  edit: (field: CronEditField | null) => void;
  save: (patch: { title?: string; task?: string; schedule?: CronSchedule }) => void;
  draft: (patch: Partial<ScheduleDraft>) => void;
  toggle: () => void;
  runNow: () => void;
  archive: (archived: boolean) => void;
  share: () => void;
  changeWithAgent: () => void;
  newTask: () => void;
  confirmDelete: (open: boolean) => void;
  remove: () => void;
}

function menuTpl({ cron }: CronDetailModel, hooks: CronDetailHooks): TemplateResult {
  const item = (glyph: Parameters<typeof icon>[0], label: string, run: () => void, danger = false) => html`
    <button
      class="menu-option ${danger ? "danger" : ""}"
      type="button"
      role="menuitem"
      @click=${() => {
        closeFormMenus();
        run();
      }}
    >
      ${icon(glyph, 16)}<span class="menu-option-copy"><span class="menu-option-label">${label}</span></span>
    </button>
  `;
  return html`<div class="menu-control form-menu-control trigger-more" data-align="right" data-drop="down">
    <button
      class="icon-btn menu-button"
      type="button"
      aria-label="More actions"
      aria-haspopup="menu"
      aria-expanded="false"
      @click=${toggleFormMenu}
    >
      ${icon(Ellipsis, 18)}
    </button>
    <div class="menu-popover" role="menu" hidden>
      ${item(Sparkles, `Change with ${brandName()}…`, hooks.changeWithAgent)} ${item(Plus, "New task", hooks.newTask)}
      ${
        cron.archived
          ? item(RotateCcw, "Unarchive", () => hooks.archive(false))
          : item(Archive, "Archive", () => hooks.archive(true))
      }
      ${item(Trash2, "Delete…", () => hooks.confirmDelete(true), true)}
    </div>
  </div>`;
}

function bannersTpl({ cron, manageable }: CronDetailModel, hooks: CronDetailHooks): TemplateResult {
  const from = cron.sharedBy ? friendlyPrincipal(cron.sharedBy) : "a teammate";
  const banners: TemplateResult[] = [];
  if (cron.archived)
    banners.push(
      html`<div class="trigger-banner">
        <span>Archived. It won't run until you restore it.</span>
        ${
          manageable
            ? html`<button class="btn" @click=${() => hooks.archive(false)}>
                ${icon(RotateCcw, 15)}<span>Unarchive</span>
              </button>`
            : nothing
        }
      </div>`,
    );
  if (!manageable)
    banners.push(
      html`<div class="trigger-banner">
        Shared from ${isPersonalScope(cron) ? friendlyPrincipal(cron.owner) : cronScopeLabel(cron)}. You can view it,
        but not change it.
      </div>`,
    );
  if (isShareInvite(cron))
    banners.push(
      html`<div class="trigger-banner">
        <span><strong>${from}</strong> shared this with you. It runs as you once you turn it on.</span>
        <span class="trigger-banner-actions">
          <button class="btn" type="button" @click=${() => hooks.confirmDelete(true)}>Decline</button>
          <button class="btn primary" type="button" @click=${hooks.toggle}>Turn on</button>
        </span>
      </div>`,
    );
  else if (cron.sharedFrom)
    banners.push(
      html`<div class="trigger-banner">
        <span
          >Shared by <strong>${from}</strong>${cron.forkedAt ? " · your edited copy" : " · linked to their task"}</span
        >
      </div>`,
    );
  return html`${banners}`;
}

function statusTpl(model: CronDetailModel, hooks: CronDetailHooks): TemplateResult {
  const { cron, now, manageable } = model;
  const running = model.runs?.at(-1)?.status === "running" ? model.runs.at(-1)! : null;
  const next = cronNextFire(cron);
  if (cron.archived) return html`<div class="cron-status"><span class="cron-status-label">Archived</span></div>`;
  if (!cron.enabled)
    return html`<div class="cron-status" data-state="paused">
      <span class="cron-status-label">Status</span>
      <span class="cron-status-value">Paused</span>
      ${
        manageable
          ? html`<button class="btn" type="button" @click=${hooks.toggle}>
              ${icon(Play, 14)}<span>Turn on</span>
            </button>`
          : nothing
      }
    </div>`;
  if (running)
    return html`<div class="cron-status" data-state="running">
      <span class="cron-status-label"><span class="day-pulse" aria-hidden="true"></span>Running now</span>
      <span class="cron-status-value">${runDurationLabel(running, now)}</span>
      ${
        running.sessionId
          ? html`<a class="btn" href=${deepLinkPath(UI_BASE, "chats", running.sessionId)}>Watch it work</a>`
          : nothing
      }
    </div>`;
  if (next == null)
    return html`<div class="cron-status">
      <span class="cron-status-label">Next run</span><span>Not scheduled</span>
    </div>`;
  const soon = countdown(next, now);
  const zone = scheduleZone(cron.schedule);
  const day = dayLabel(next, now, zone);
  const clock = clockLabel(next, zone);
  return html`<div class="cron-status">
    <span class="cron-status-label">Next run</span>
    <span class="cron-status-value">${soon || day}</span>
    <span class="cron-status-at">${soon ? `${day} at ${clock}` : clock}</span>
  </div>`;
}

function lastRunTpl({ runs, now }: CronDetailModel, zone: string | undefined): TemplateResult | typeof nothing {
  const last = runs?.findLast((run) => run.endedAt !== undefined);
  if (!last) return nothing;
  return html`<div class="cron-last" data-tone=${runTone(last.status)}>
    <span>Last run</span>
    <span
      >${dayLabel(last.firedAt, now, zone)} ${clockLabel(last.firedAt, zone)} ·
      <strong>${runWord(last.status) || `took ${runDurationLabel(last, now)}`}</strong></span
    >
  </div>`;
}

function scheduleCard(model: CronDetailModel, hooks: CronDetailHooks): TemplateResult {
  const { cron, now, manageable } = model;
  if (model.edit === "schedule" && model.draft)
    return html`<div class="trigger-card cron-when">
      ${schedulePicker(
        model.draft,
        { change: hooks.draft, save: (schedule) => hooks.save({ schedule }), cancel: () => hooks.edit(null) },
        now,
      )}
    </div>`;
  const next = cronNextFire(cron);
  const zone = scheduleZone(cron.schedule);
  const later =
    next == null
      ? []
      : scheduleFires(cron.schedule, next + 1, { count: 3, anchor: next + (cron.schedule.everyMs ?? 0) });
  return html`<div class="trigger-card cron-when">
    ${statusTpl(model, hooks)} ${lastRunTpl(model, zone)}
    <div class="cron-when-rule">
      <div>
        <div class="cron-when-main">${describeSchedule(cron.schedule)}</div>
        ${cron.schedule.cron ? html`<div class="cron-when-sub">${timezoneLabel(cron.schedule.timezone)}</div>` : nothing}
      </div>
      ${
        manageable
          ? html`<button class="btn" type="button" @click=${() => hooks.edit("schedule")}>Change</button>`
          : nothing
      }
    </div>
    ${
      later.length
        ? html`<ol class="cron-later" aria-label="After that">
            ${later.map((at) => html`<li><span>${dayLabel(at, now, zone)}</span><span>${clockLabel(at, zone)}</span></li>`)}
          </ol>`
        : nothing
    }
  </div>`;
}

function runWhen(run: CronRunView, now: number, zone: string | undefined): string {
  return `${dayLabel(run.firedAt, now, zone)} ${clockLabel(run.firedAt, zone)}`;
}

const STRIP_SLOTS = 20;
const FEED_FOLD = 6;

function runStrip(runs: CronRunView[], now: number, zone: string | undefined): TemplateResult {
  const shown = runs.slice(-STRIP_SLOTS);
  const longest = shown.reduce((slowest, run) =>
    (run.endedAt ?? now) - run.firedAt > (slowest.endedAt ?? now) - slowest.firedAt ? run : slowest,
  );
  const span = Math.max(1, (longest.endedAt ?? now) - longest.firedAt);
  return html`<div class="run-strip-wrap">
    <div class="run-strip" role="img" aria-label=${`How long the last ${shown.length} runs took`}>
      ${shown.map((run) => {
        const share = Math.sqrt(Math.max(0, (run.endedAt ?? now) - run.firedAt) / span);
        const label = `${runWhen(run, now, zone)} · ${runWord(run.status) || "took"} ${runDurationLabel(run, now)}`;
        const style = `height:${(16 + share * 84).toFixed(1)}%`;
        return run.sessionId
          ? html`<a
              class="run-bar"
              data-tone=${runTone(run.status)}
              style=${style}
              href=${deepLinkPath(UI_BASE, "chats", run.sessionId)}
              aria-label=${label}
              ${tip(label)}
            ></a>`
          : html`<span class="run-bar" data-tone=${runTone(run.status)} style=${style} ${tip(label)}></span>`;
      })}
    </div>
    <div class="run-strip-caption">
      <span>Time per run, oldest to latest · longest ${runDurationLabel(longest, now)}</span>
    </div>
  </div>`;
}

function runItem(run: CronRunView, now: number, zone: string | undefined): TemplateResult {
  const tone = runTone(run.status);
  const body = run.note ?? run.reply ?? "";
  return html`<li class="run" data-tone=${tone}>
    <span class="run-dot" aria-hidden="true"></span>
    <div class="run-head">
      <span class="run-when">${runWhen(run, now, zone)}</span>
      ${runWord(run.status) ? html`<span class="run-word">${runWord(run.status)}</span>` : nothing}
      <span class="run-took">${run.endedAt === undefined ? "for" : "took"} ${runDurationLabel(run, now)}</span>
      ${
        run.sessionId
          ? html`<a class="run-open" href=${deepLinkPath(UI_BASE, "chats", run.sessionId)}
              >Open${icon(ExternalLink, 12)}</a
            >`
          : nothing
      }
    </div>
    ${
      body
        ? html`<button
            class=${run.note ? "run-body run-note" : "run-body"}
            type="button"
            dir="auto"
            aria-expanded="false"
            @click=${(event: Event) => {
              const button = event.currentTarget as HTMLElement;
              button.setAttribute("aria-expanded", button.getAttribute("aria-expanded") === "true" ? "false" : "true");
            }}
          >
            ${body}
          </button>`
        : nothing
    }
  </li>`;
}

function runsSection({ cron, runs, now }: CronDetailModel): TemplateResult {
  const note = cron.lastFireNote
    ? html`<div class="cron-note">
        <span>${cron.lastFireNote.by ? `Note from ${cron.lastFireNote.by}` : "Note for the next run"}</span>
        <span dir="auto">${cron.lastFireNote.text}</span>
      </div>`
    : nothing;
  if (!runs)
    return triggerSection(
      "Runs",
      html`${note}
        <div class="hint">Loading…</div>`,
    );
  if (!runs.length)
    return triggerSection(
      "Runs",
      html`${note}
        <div class="hint">No runs yet.</div>`,
    );
  const zone = scheduleZone(cron.schedule);
  const recent = [...runs].reverse();
  const ended = runs.filter((run) => run.status !== "running");
  const failed = ended.filter((run) => runTone(run.status) === "bad").length;
  const summary = failed ? `${failed} of ${ended.length} failed` : `All ${ended.length} succeeded`;
  return triggerSection(
    "Runs",
    html`${note}
      <div class="trigger-card run-card">
        ${runStrip(runs, now, zone)}
        <ol class="run-list">
          ${recent.slice(0, FEED_FOLD).map((run) => runItem(run, now, zone))}
        </ol>
        ${
          recent.length > FEED_FOLD
            ? html`<details class="run-earlier">
                <summary>Show ${recent.length - FEED_FOLD} earlier runs</summary>
                <ol class="run-list">
                  ${recent.slice(FEED_FOLD).map((run) => runItem(run, now, zone))}
                </ol>
              </details>`
            : nothing
        }
      </div>`,
    ended.length ? html`<span class="trigger-section-note">${summary}</span>` : nothing,
  );
}

export function cronDeleteDialog(cron: CronView, close: () => void, remove: () => void): TemplateResult {
  const invite = isShareInvite(cron);
  return html`<div
    class="project-dialog-backdrop"
    @click=${(event: MouseEvent) => event.target === event.currentTarget && close()}
  >
    <div
      class="project-dialog trigger-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cron-delete-title"
      @keydown=${(event: KeyboardEvent) => trapDialogFocus(event, close)}
    >
      <div class="project-dialog-head">
        <div>
          <h2 id="cron-delete-title">${invite ? "Decline" : "Delete"} <bdi>${cronTitle(cron)}</bdi>?</h2>
        </div>
      </div>
      <p>
        ${
          invite
            ? "This removes your copy before it ever runs. The person who shared it keeps theirs."
            : "This permanently removes the schedule and its retained run history. Archive it instead if you may need it later."
        }
      </p>
      <div class="project-dialog-actions">
        <button class="btn" type="button" data-dialog-cancel @click=${close}>Cancel</button>
        <button class="btn danger" type="button" @click=${remove}>${invite ? "Decline" : "Delete permanently"}</button>
      </div>
    </div>
  </div>`;
}

export function cronDetailTpl(model: CronDetailModel, hooks: CronDetailHooks): TemplateResult {
  const { cron, mine, manageable } = model;
  const fixedText = cron.message !== undefined;
  const active = manageable && !cron.archived;
  return html`<div class="trigger-page trigger-detail cron-detail">
    ${listBackLink("Scheduled", hooks.back)}
    <header class="trigger-head">
      ${triggerTitle({
        title: cronTitle(cron),
        editing: model.edit === "title",
        editable: manageable,
        start: () => hooks.edit("title"),
        save: (title) => hooks.save({ title }),
        cancel: () => hooks.edit(null),
      })}
      <div class="trigger-head-actions">
        ${
          active
            ? triggerSwitch({
                on: cron.enabled,
                label: "Scheduled task on",
                hint: cron.enabled ? "Pause this task" : "Turn this task on",
                showState: true,
                toggle: hooks.toggle,
              })
            : nothing
        }
        ${
          active && cron.enabled
            ? html`<button class="btn" type="button" @click=${hooks.runNow}>
                ${icon(Play, 15)}<span>Run now</span>
              </button>`
            : nothing
        }
        ${mine ? shareButton({ type: "cron", id: cron.id, title: cronTitle(cron), owner: cron.ownerScopeId }) : nothing}
        ${manageable ? menuTpl(model, hooks) : nothing}
      </div>
    </header>
    ${model.notice ? html`<div class="action-notice">${model.notice}</div>` : nothing} ${bannersTpl(model, hooks)}
    <div class="trigger-columns">
      <div class="trigger-next">${triggerSection("Schedule", scheduleCard(model, hooks))}</div>
      <div class="trigger-main">
        ${instructionsCard({
          label: fixedText ? "Message" : "Instructions",
          text: cronText(cron),
          editing: model.edit === "task",
          editable: manageable && !fixedText,
          aside: fixedText ? html`<span class="trigger-section-note">Sent word for word</span>` : nothing,
          start: () => hooks.edit("task"),
          save: (task) => hooks.save({ task }),
          cancel: () => hooks.edit(null),
        })}
        ${manageable ? runsSection(model) : nothing}
      </div>
      <div class="trigger-more">
        ${triggerSection("Delivers to", cronDeliveryList(cron, mine, mine && !cron.copies ? model.shares : [], hooks.share))}
        ${triggerSection(
          "Details",
          factCard([
            ["Lives in", scopeChip(cron.ownerScopeId, scopeChipName(cron))],
            ["Owner", mine ? nothing : friendlyPrincipal(cron.owner)],
            ["Created", new Date(cron.createdAt).toLocaleDateString([], { dateStyle: "medium" })],
            ["ID", copyField(cron.id, "ID")],
          ]),
        )}
      </div>
    </div>
    ${model.confirmingDelete ? cronDeleteDialog(cron, () => hooks.confirmDelete(false), hooks.remove) : nothing}
  </div>`;
}
