import "./project-room.css";
import { html, nothing, type TemplateResult } from "lit";
import {
  ArrowUp,
  Box,
  CalendarRange,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  Lock,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Repeat,
  Rocket,
  ScrollText,
  Trash2,
  Webhook,
  type IconNode,
} from "lucide";
import { editStandingOrders, standingOrders } from "./ambient-policy";
import { api, type CoreContext, type CoreSession } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { openAppById } from "./apps-page";
import { composerInput, imeComposing, resizeComposerInput } from "./composer-input";
import {
  bareName,
  contextMeta,
  contextsState,
  drawContexts,
  isProjectOwner,
  projectPeople,
  reloadScopeResources,
  renameProject,
  selectContext,
  sessionsIn,
  setProjectIcon,
  type ScopeApp,
  type ScopeSkill,
} from "./contexts";
import { cronRunSummary, cronRunSummaryTitle, describeSchedule } from "./cron-format";
import { openCronById, type CronView } from "./crons";
import { UI_BASE } from "./deep-link";
import { clearDraft, saveDraft, storedDraft } from "./drafts";
import { fileRow } from "./files";
import { icon } from "./icons";
import { listBackLink, listRowsTpl } from "./list-page";
import { openProjectIconPicker } from "./project-icon";
import { projectSetupTpl } from "./project-setup";
import { contextTileTpl, contextTintStyle } from "./project-tile";
import { activityOf, rowIndicators, surfaceOf } from "./session-list";
import { groupDmTitle, openSession, renderList, startNewChat, workingMark } from "./sessions";
import { appState, switchView } from "./shell";
import { openSkillById } from "./skills";
import { chatSurfaceMark } from "./surface-mark";
import { tip } from "./tooltip";
import { actionSnippet, relTime, renameField } from "./ui";
import { openWebhookById, type WebhookView } from "./webhooks";

const SECTION_PREVIEW_ROWS = 6;
const COMPOSE_MIN_HEIGHT = 36;

const STARTERS = [
  {
    glyph: CalendarRange,
    label: "Plan the first week",
    blurb: "Goals, owners, first steps",
    prompt: "Help me plan the first week of work here: the goal, who owns what, and the first three things to do.",
  },
  {
    glyph: FileText,
    label: "Write the brief",
    blurb: "One page everyone can read",
    prompt: "Draft a one-page brief for this project. Ask me what you need to know first.",
  },
  {
    glyph: Repeat,
    label: "Set a weekly check-in",
    blurb: "What changed, what's stuck",
    prompt: "Set up a weekly check-in for this project that sums up what changed and what is stuck.",
  },
];

const roomState = {
  renaming: false,
  renameValue: "",
  notice: "",
  dropping: false,
  expanded: new Set<string>(),
};
const resourceBusy = new Set<string>();

export function resetProjectRoom(): void {
  roomState.renaming = false;
  roomState.renameValue = "";
  roomState.notice = "";
  roomState.dropping = false;
  roomState.expanded.clear();
}

function draftKey(scopeId: string): string {
  return `project-compose:${appState.me?.user ?? "anon"}:${scopeId}`;
}

function composeInput(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>(".project-compose .composer-input");
}

function chatScope(c: CoreContext): string | null {
  return c.kind === "personal" ? null : c.scopeId;
}

async function startChatWith(c: CoreContext, text: string): Promise<void> {
  const conversation = startNewChat(chatScope(c), c.name);
  const agent = conversation?.state.agent;
  if (!conversation || !agent || !text) return;
  clearDraft(draftKey(c.scopeId));
  conversation.composer.fillSuggestedPrompt(text, agent);
  await conversation.composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
  if (conversation.state.agent === agent) await conversation.composer.submit(text);
}

function dropFiles(event: DragEvent, c: CoreContext): void {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  roomState.dropping = false;
  const conversation = startNewChat(chatScope(c), c.name);
  const agent = conversation?.state.agent;
  if (conversation && agent) void conversation.composer.onDrop(event, agent);
}

function setDropping(event: DragEvent, dropping: boolean): void {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  const form = event.currentTarget as HTMLElement;
  if (!dropping && event.relatedTarget instanceof Node && form.contains(event.relatedTarget)) return;
  if (roomState.dropping === dropping) return;
  roomState.dropping = dropping;
  drawContexts();
}

function fillStarter(c: CoreContext, prompt: string): void {
  saveDraft(draftKey(c.scopeId), prompt);
  drawContexts();
  const input = composeInput();
  if (!input) return;
  input.focus();
  input.setSelectionRange(prompt.length, prompt.length);
}

function composeTpl(c: CoreContext, title: string): TemplateResult {
  const key = draftKey(c.scopeId);
  const draft = storedDraft(key);
  const submit = (): void => void startChatWith(c, storedDraft(key).trim());
  queueMicrotask(() => {
    const input = composeInput();
    if (input) resizeComposerInput(input, COMPOSE_MIN_HEIGHT);
  });
  return html`<form
    class="composer-wrap project-compose ${roomState.dropping ? "dropping" : ""}"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      submit();
    }}
    @dragover=${(event: DragEvent) => setDropping(event, true)}
    @dragleave=${(event: DragEvent) => setDropping(event, false)}
    @drop=${(event: DragEvent) => dropFiles(event, c)}
  >
    ${composerInput({
      value: draft,
      placeholder: `Start a chat in ${bareName(title)}`,
      label: `Start a chat in ${title}`,
      disabled: false,
      onInput: (event) => {
        const input = event.currentTarget as HTMLTextAreaElement;
        saveDraft(key, input.value);
        drawContexts();
      },
      onKeydown: (event) => {
        if (event.key !== "Enter" || event.shiftKey || imeComposing(event)) return;
        event.preventDefault();
        if (storedDraft(key).trim()) submit();
      },
    })}
    <button class="send-btn" type="submit" aria-label="Start chat" ${tip("Start chat")} ?disabled=${!draft.trim()}>
      ${icon(ArrowUp, 16)}
    </button>
    ${roomState.dropping ? html`<div class="project-compose-drop">Drop to start a chat with these files</div>` : nothing}
  </form>`;
}

function pickIcon(event: Event, scopeId: string): void {
  const anchor = event.currentTarget as HTMLElement;
  const project = contextsState.list.find((context) => context.scopeId === scopeId)?.project;
  if (!project) return;
  openProjectIconPicker({
    anchor,
    current: project.icon,
    onPick: async (value) => {
      const latest = contextsState.list.find((context) => context.scopeId === scopeId)?.project;
      const error = latest ? await setProjectIcon(latest, value) : "This project is no longer available.";
      renderList();
      return error;
    },
  });
}

async function commitRename(c: CoreContext): Promise<void> {
  if (!roomState.renaming || !c.project) return;
  const name = roomState.renameValue.trim();
  roomState.renaming = false;
  if (name && name !== c.project.name && !(await renameProject(c.project, name)))
    roomState.notice = "Couldn't rename this project. Try again.";
  renderList();
  drawContexts();
  document.querySelector<HTMLElement>(".project-hero-name-edit")?.focus();
}

function heroName(c: CoreContext, title: string): TemplateResult {
  const lock = c.isPrivate
    ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 14)}</span>`
    : nothing;
  if (roomState.renaming)
    return html`<div class="project-hero-rename">
      ${renameField({
        label: "Rename project",
        value: roomState.renameValue,
        input: (value) => {
          roomState.renameValue = value;
        },
        commit: () => void commitRename(c),
        cancel: () => {
          roomState.renaming = false;
          drawContexts();
        },
      })}
    </div>`;
  if (!c.project || !isProjectOwner(c))
    return html`<h1 class="pane-title project-hero-name"><span dir="auto">${title}</span>${lock}</h1>`;
  return html`<h1 class="pane-title project-hero-name">
    <button
      class="project-hero-name-edit"
      type="button"
      aria-label=${`Rename ${title}`}
      ${tip("Rename")}
      @click=${() => {
        roomState.renaming = true;
        roomState.renameValue = title;
        roomState.notice = "";
        drawContexts();
        const input = document.querySelector<HTMLInputElement>(".project-hero-rename input");
        input?.focus();
        input?.select();
      }}
    >
      <span dir="auto">${title}</span>${icon(Pencil, 14)}
    </button>
  </h1>`;
}

function heroMeta(c: CoreContext, sessions: CoreSession[]): string {
  const separate = "The agent's files and memory here are separate from your other contexts.";
  if (c.kind === "personal") return `Just you. Your web chats and DMs with the agent live here. ${separate}`;
  if (!c.project)
    return `Shared with everyone in this ${c.kind === "group" ? "group conversation" : "channel"}. ${separate}`;
  const people = projectPeople(c).length;
  const chats = Math.max(c.sessionCount, sessions.length);
  const latest = sessions[0] ? activityOf(sessions[0]) : c.lastActivityAt;
  return [
    `${people} ${people === 1 ? "person" : "people"}`,
    chats ? `${chats} ${chats === 1 ? "chat" : "chats"}` : "",
    latest ? `active ${relTime(latest)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function heroLive(sessions: CoreSession[]): TemplateResult | typeof nothing {
  const working = sessions.find((s) => rowIndicators(s, null).working);
  if (!working) return nothing;
  return html`<button class="project-hero-live" type="button" @click=${() => void openSession(working)}>
    ${workingMark()}<span dir="auto">Working on ${groupDmTitle(working)}</span>
  </button>`;
}

function heroCharter(scopeId: string): TemplateResult | typeof nothing {
  const orders = standingOrders(scopeId);
  if (orders === null) return nothing;
  if (orders === undefined) return html`<span class="bot-note project-charter loading" aria-hidden="true"></span>`;
  return html`<button
    class="bot-note project-charter ${orders ? "" : "empty"}"
    type="button"
    aria-label=${orders ? "Edit standing orders" : "Add standing orders"}
    ${tip(orders ? "Standing orders. Click to edit" : "Tell the agent what to watch for and do on its own here")}
    @click=${editStandingOrders}
  >
    ${icon(ScrollText, 14)}<span class="bot-note-text" dir="auto">${orders || "Add standing orders"}</span>
  </button>`;
}

function heroTpl(c: CoreContext, title: string, sessions: CoreSession[]): TemplateResult {
  const tile = contextTileTpl(c, 60);
  return html`<header class="project-hero">
    ${
      c.project
        ? html`<button
            class="project-hero-tile project-icon-trigger"
            type="button"
            aria-label=${c.project.icon ? "Change icon" : "Add icon"}
            aria-haspopup="dialog"
            ${tip(c.project.icon ? "Change icon" : "Add icon")}
            @click=${(event: Event) => pickIcon(event, c.scopeId)}
          >
            ${tile}
          </button>`
        : html`<span class="project-hero-tile">${tile}</span>`
    }
    <div class="project-hero-text">
      ${heroName(c, title)}
      <p class="project-hero-meta">${heroMeta(c, sessions)}</p>
      ${heroLive(sessions)} ${heroCharter(c.scopeId)}
    </div>
  </header>`;
}

function chatRow(s: CoreSession): TemplateResult {
  const marks = rowIndicators(s, null);
  return shelfRow(
    MessageSquare,
    () => void openSession(s),
    html`<span class=${s.unread ? "project-shelf-unread" : ""}>${groupDmTitle(s)}</span>`,
    html`${marks.working ? workingMark() : nothing}
      ${marks.awaiting ? html`<span class="awaiting-dot" aria-label="Waiting for your reply"></span>` : nothing}
      ${s.unread ? html`<span class="unread-dot" role="img" aria-label="Unread"></span>` : nothing}
      ${surfaceOf(s) === "chat" ? chatSurfaceMark(s, 13, "surface surface-mark") : nothing}
      ${surfaceOf(s) === "core" ? html`<span class="badge">core</span>` : nothing}
      ${s.canContinue ? nothing : html`<span class="ro-lock" ${tip("Read-only. Replies happen on the original surface")}>${icon(Lock, 12)}</span>`}
      <span class="list-row-date">${relTime(activityOf(s))}</span>`,
  );
}

async function manage(key: string, failure: string, run: () => Promise<unknown>): Promise<void> {
  if (resourceBusy.has(key)) return;
  resourceBusy.add(key);
  drawContexts();
  try {
    await run();
    await reloadScopeResources();
  } catch (e) {
    contextsState.resourcesNotice = errMessage(e, failure);
  } finally {
    resourceBusy.delete(key);
    drawContexts();
  }
}

function manageCron(id: string, action: "enable" | "disable" | "delete"): void {
  if (action === "delete" && !confirm("Delete this cron? This can't be undone.")) return;
  void manage(`cron:${id}`, "Couldn't update that cron.", () =>
    action === "delete"
      ? api(`/api/crons/${encodeURIComponent(id)}`, { method: "DELETE" })
      : api(`/api/crons/${encodeURIComponent(id)}/${action}`, { method: "POST" }),
  );
}

function deleteSkill(id: string): void {
  if (!confirm("Delete this skill? This can't be undone.")) return;
  void manage(`skill:${id}`, "Couldn't delete that skill.", () =>
    api(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
  );
}

function rowAction(label: string, glyph: IconNode, busy: boolean, run: () => void, danger = false): TemplateResult {
  return html`<button
    class="icon-btn compact subtle project-shelf-action ${danger ? "danger" : ""}"
    type="button"
    aria-label=${label}
    ${tip(label)}
    ?disabled=${busy}
    @click=${run}
  >
    ${icon(glyph, 14)}
  </button>`;
}

function shelfRow(
  glyph: IconNode,
  open: () => void,
  title: unknown,
  meta: unknown,
  actions: unknown = nothing,
): TemplateResult {
  return html`<div class="list-row project-shelf-row">
    <button class="project-shelf-open" type="button" @click=${open}>
      <span class="file-row-icon">${icon(glyph, 16)}</span>
      <span class="list-row-title" dir="auto">${title}</span>
      <span class="list-row-meta">${meta}</span>
    </button>
    ${actions === nothing ? nothing : html`<span class="project-shelf-actions">${actions}</span>`}
  </div>`;
}

function openItem(view: "crons" | "webhooks" | "skills" | "apps", prime: (id: string) => void, id: string): void {
  prime(id);
  switchView(view);
}

function cronRow(c: CronView, manageable: boolean): TemplateResult {
  const busy = resourceBusy.has(`cron:${c.id}`);
  let state: TemplateResult | typeof nothing = nothing;
  if (c.archived) state = html`<span class="badge">archived</span>`;
  else if (!c.enabled) state = html`<span class="badge">paused</span>`;
  return shelfRow(
    Clock,
    () => openItem("crons", openCronById, c.id),
    c.title ?? actionSnippet(c.message ?? c.action ?? ""),
    html`${state}<span class="list-row-date" ${tip(cronRunSummaryTitle(c))}
        >${describeSchedule(c.schedule)} · ${cronRunSummary(c)}</span
      >`,
    manageable && !c.archived
      ? html`${rowAction(c.enabled ? "Pause" : "Resume", c.enabled ? Pause : Play, busy, () =>
          manageCron(c.id, c.enabled ? "disable" : "enable"),
        )}${rowAction("Delete", Trash2, busy, () => manageCron(c.id, "delete"), true)}`
      : nothing,
  );
}

function webhookRow(w: WebhookView): TemplateResult {
  let lastRun = "never fired";
  if (w.lastError) lastRun = "error";
  else if (w.lastFiredAt) lastRun = relTime(w.lastFiredAt);
  return shelfRow(
    Webhook,
    () => openItem("webhooks", openWebhookById, w.id),
    w.title ?? actionSnippet(w.action),
    html`${w.enabled ? nothing : html`<span class="badge">paused</span>`}<span class="list-row-date"
        >${w.verification.scheme} · ${lastRun}</span
      >`,
  );
}

function skillRow(s: ScopeSkill, manageable: boolean): TemplateResult {
  const busy = resourceBusy.has(`skill:${s.id}`);
  return shelfRow(
    Box,
    () => openItem("skills", openSkillById, s.id),
    html`${s.name}${s.description ? html`<span class="project-shelf-desc">${s.description}</span>` : nothing}`,
    s.status === "published" ? nothing : html`<span class="badge">${s.status}</span>`,
    manageable ? rowAction("Delete", Trash2, busy, () => deleteSkill(s.id), true) : nothing,
  );
}

function appRow(d: ScopeApp): TemplateResult {
  return shelfRow(
    Rocket,
    () => openItem("apps", openAppById, d.id),
    d.name,
    html`${d.status === "running" ? nothing : html`<span class="badge">${d.status}</span>`}<span class="list-row-date"
        >${d.permission === "write" ? "can manage" : "can view"} · v${d.currentVersion}</span
      >`,
  );
}

interface ShelfSection {
  key: string;
  label: string;
  rows: TemplateResult[];
  link?: { href: string; label: string };
}

function shelfSection(section: ShelfSection): TemplateResult {
  const expanded = roomState.expanded.has(section.key);
  const capped = section.rows.length > SECTION_PREVIEW_ROWS;
  const rows = capped && !expanded ? section.rows.slice(0, SECTION_PREVIEW_ROWS) : section.rows;
  return html`<section class="list-group project-shelf" aria-label=${section.label}>
    <div class="project-shelf-head">
      <h2>${section.label}<span class="project-shelf-count">${section.rows.length}</span></h2>
      ${section.link ? html`<a href=${section.link.href}>${section.link.label}</a>` : nothing}
    </div>
    ${listRowsTpl(rows)}
    ${
      capped
        ? html`<button
            class="project-shelf-more"
            type="button"
            aria-expanded=${expanded ? "true" : "false"}
            @click=${() => {
              if (expanded) roomState.expanded.delete(section.key);
              else roomState.expanded.add(section.key);
              drawContexts();
            }}
          >
            ${icon(expanded ? ChevronUp : ChevronDown, 13)}
            <span>${expanded ? "Show fewer" : `Show ${section.rows.length - SECTION_PREVIEW_ROWS} more`}</span>
          </button>`
        : nothing
    }
  </section>`;
}

function resourceSections(scopeId: string): ShelfSection[] {
  const r = contextsState.resourcesScope === scopeId ? contextsState.resources : null;
  if (!r) return [];
  const scoped = (view: string, label: string): ShelfSection["link"] => ({
    href: `${UI_BASE}/${view}?scope=${encodeURIComponent(scopeId)}`,
    label: `Open in ${label}`,
  });
  const all = (view: string): ShelfSection["link"] => ({ href: `${UI_BASE}/${view}`, label: `All ${view}` });
  const skills = r.skills.filter((skill) => skill.status !== "archived");
  return [
    { key: "files", label: "Files", rows: r.files.map(fileRow), link: scoped("files", "Files") },
    { key: "skills", label: "Skills", rows: skills.map((s) => skillRow(s, r.manageable)), link: all("skills") },
    { key: "crons", label: "Crons", rows: r.crons.map((c) => cronRow(c, r.manageable)), link: all("crons") },
    { key: "webhooks", label: "Webhooks", rows: r.webhooks.map(webhookRow), link: all("webhooks") },
    { key: "apps", label: "Apps", rows: r.apps.map(appRow), link: scoped("apps", "Apps") },
  ].filter((section) => section.rows.length);
}

function shelfTpl(c: CoreContext, sessions: CoreSession[]): TemplateResult {
  const loaded = contextsState.resourcesScope === c.scopeId && contextsState.resources;
  const sections = resourceSections(c.scopeId);
  const empty = loaded && !sessions.length && !sections.length;
  return html`
    ${
      empty
        ? html`<div class="project-starters">
            <h2>Start something</h2>
            <p>
              Say what you're working on, or drop files on the box above. The chats, files, skills and automations made
              along the way collect in this project.
            </p>
            <div class="project-starter-list">
              ${STARTERS.map(
                (starter) =>
                  html`<button class="project-starter" type="button" @click=${() => fillStarter(c, starter.prompt)}>
                    <span class="project-starter-glyph">${icon(starter.glyph, 15)}</span
                    ><span class="project-starter-label">${starter.label}</span
                    ><span class="project-starter-blurb">${starter.blurb}</span>
                  </button>`,
              )}
            </div>
          </div>`
        : nothing
    }
    ${sessions.length ? shelfSection({ key: "chats", label: "Chats", rows: sessions.map(chatRow) }) : nothing}
    ${
      loaded && !sessions.length && !empty
        ? html`<section class="list-group project-shelf" aria-label="Chats">
            <div class="project-shelf-head"><h2>Chats</h2></div>
            <div class="project-shelf-none">No chats here yet. Start one above.</div>
          </section>`
        : nothing
    }
    ${contextsState.resourcesNotice ? html`<div class="status">${contextsState.resourcesNotice}</div>` : nothing}
    ${!loaded && contextsState.resourcesLoading ? html`<div class="project-shelf-loading">Loading this project…</div>` : nothing}
    ${sections.map(shelfSection)}
  `;
}

export function projectRoomTpl(c: CoreContext): TemplateResult {
  const { title } = contextMeta(c);
  const sessions = sessionsIn(c.scopeId);
  return html`<div class="project-page project-room" style=${contextTintStyle(c)}>
    ${listBackLink("Projects", () => selectContext(null))} ${heroTpl(c, title, sessions)}
    ${roomState.notice ? html`<div class="form-error" role="alert">${roomState.notice}</div>` : nothing}
    <div class="project-room-body">
      <div class="project-room-main">${composeTpl(c, title)} ${shelfTpl(c, sessions)}</div>
      ${projectSetupTpl(c)}
    </div>
  </div>`;
}
