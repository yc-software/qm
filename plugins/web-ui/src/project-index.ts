import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ChevronDown, ChevronRight, Dices, Lock, Plus, Search } from "lucide";
import type { CoreContext, CoreSession, ProjectIcon } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import {
  bareName,
  contextMeta,
  contextsState,
  createProject,
  drawContexts,
  projectPeople,
  selectContext,
  sessionsIn,
} from "./contexts";
import { restoreDialogFocus } from "./dialog-focus";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import { contextTileTpl, contextTintStyle, monogram, tileTintStyle, tileTpl } from "./project-tile";
import { activityOf, rowIndicators } from "./session-list";
import { groupDmTitle, startNewChat, workingMark } from "./sessions";
import { appState } from "./shell";
import { tip } from "./tooltip";
import { relTime } from "./ui";

const STARTER_EMOJI = [..."🚀🧭📚🎯🧪🪴🧩🎨📦🔭⚓🧵🎒🪁🍋🦉🐙🌋🪐🎻🧱🔬🪄⛵🌱💡🔥🍀🎲🧲"];

const indexState = {
  query: "",
  quietShown: false,
  morph: null as string | null,
  creating: false,
  createName: "",
  createIcon: starterIcon(),
  createRolls: 0,
  createSaving: false,
  createError: "",
};

let createOpener: HTMLElement | null = null;
let createSeq = 0;

function starterIcon(not?: ProjectIcon): ProjectIcon {
  const pool = STARTER_EMOJI.filter((value) => !(not?.kind === "emoji" && not.value === value));
  return { kind: "emoji", value: pool[Math.floor(Math.random() * pool.length)]! };
}

export function resetProjectIndex(): void {
  createSeq++;
  createOpener = null;
  indexState.query = "";
  indexState.quietShown = false;
  indexState.morph = null;
  closeCreateState();
}

export function setIndexMorph(scopeId: string): void {
  indexState.morph = scopeId;
}

function closeCreateState(): void {
  indexState.creating = false;
  indexState.createName = "";
  indexState.createSaving = false;
  indexState.createError = "";
}

function focusCreateName(): void {
  queueMicrotask(() => document.querySelector<HTMLInputElement>("#project-name")?.focus());
}

function openCreate(): void {
  if (!indexState.creating) {
    createOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    indexState.creating = true;
    indexState.createIcon = starterIcon(indexState.createIcon);
    indexState.createRolls = 0;
    drawContexts();
  }
  focusCreateName();
}

function closeCreate(): void {
  createSeq++;
  closeCreateState();
  drawContexts();
  queueMicrotask(() => {
    const target = createOpener;
    createOpener = null;
    restoreDialogFocus(target, () => document.querySelector<HTMLElement>(".project-create-button"));
  });
}

function rollIcon(): void {
  indexState.createIcon = starterIcon(indexState.createIcon);
  indexState.createRolls++;
  drawContexts();
}

async function submitCreate(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (indexState.createSaving) return;
  const name = indexState.createName.trim();
  if (!name) {
    indexState.createError = "Give it a name first.";
    drawContexts();
    focusCreateName();
    return;
  }
  const seq = ++createSeq;
  indexState.createSaving = true;
  indexState.createError = "";
  drawContexts();
  try {
    const context = await createProject(name, indexState.createIcon);
    if (seq !== createSeq) return drawContexts();
    closeCreateState();
    selectContext(context.scopeId);
  } catch (error) {
    if (seq !== createSeq) return;
    indexState.createSaving = false;
    indexState.createError = errMessage(error, "Couldn't create that project.");
    drawContexts();
    focusCreateName();
  }
}

function createRow(): TemplateResult {
  const name = indexState.createName.trim();
  const letter = html`<span class="project-tile-letter" aria-hidden="true">${monogram(name)}</span>`;
  return html`<form
    class="project-row project-create-row"
    style=${tileTintStyle("new-project", indexState.createIcon)}
    @submit=${(event: SubmitEvent) => void submitCreate(event)}
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === "Escape" && !indexState.createSaving) closeCreate();
    }}
  >
    <button
      class="project-create-roll"
      type="button"
      data-roll=${indexState.createRolls % 2}
      aria-label="Roll a different icon"
      ${tip("Roll a different icon")}
      ?disabled=${indexState.createSaving}
      @click=${rollIcon}
    >
      ${tileTpl(tileTintStyle("new-project", indexState.createIcon), indexState.createIcon, letter, 44)}
      <span class="project-create-dice" aria-hidden="true">${icon(Dices, 11)}</span>
    </button>
    <div class="project-row-main">
      <input
        id="project-name"
        class="project-create-input"
        data-focus-key="project-name"
        name="name"
        maxlength="200"
        autocomplete="off"
        aria-label="Project name"
        placeholder="Name your project"
        .value=${live(indexState.createName)}
        ?disabled=${indexState.createSaving}
        @input=${(event: InputEvent) => {
          indexState.createName = (event.currentTarget as HTMLInputElement).value;
          indexState.createError = "";
          drawContexts();
        }}
      />
      <div class="project-row-sub ${indexState.createError ? "error" : ""}" aria-live="polite">
        ${indexState.createError || "Enter to create. Add people once you're in."}
      </div>
    </div>
    <div class="project-create-actions">
      <button class="btn" type="button" ?disabled=${indexState.createSaving} @click=${closeCreate}>Cancel</button>
      <button class="btn primary" type="submit" ?disabled=${indexState.createSaving}>
        ${indexState.createSaving ? "Creating…" : "Create"}
      </button>
    </div>
  </form>`;
}

function chatCount(c: CoreContext): string {
  return c.sessionCount === 1 ? "1 chat" : `${c.sessionCount} chats`;
}

function latestTpl(c: CoreContext, latest: CoreSession | undefined): TemplateResult {
  if (!latest) {
    const text = c.sessionCount && c.lastActivityAt ? `Active ${relTime(c.lastActivityAt)}` : "No chats yet";
    return html`<div class="project-row-latest quiet">${text}</div>`;
  }
  const working = rowIndicators(latest, null).working;
  return html`<div class="project-row-latest ${working ? "working" : ""}">
    <span class="project-row-latest-title" dir="auto">${groupDmTitle(latest)}</span>
    <span class="project-row-latest-when"
      >${working ? html`${workingMark()}<span>Working now</span>` : relTime(activityOf(latest))}</span
    >
  </div>`;
}

function rowSub(c: CoreContext): string {
  const people = projectPeople(c).length;
  const who = c.project ? `${people} ${people === 1 ? "person" : "people"}` : "Just you";
  return c.sessionCount ? `${who} · ${chatCount(c)}` : who;
}

function myself(): NonNullable<CoreContext["groupMembers"]>[number] {
  const user = appState.me?.user ?? "";
  for (const context of contextsState.list) {
    const member = context.project?.members.find((candidate) => candidate.principalId === user);
    if (member) return member;
  }
  return { principalId: user, displayName: appState.me?.displayName?.trim() || user };
}

function startChat(event: Event, c: CoreContext): void {
  event.stopPropagation();
  startNewChat(c.kind === "personal" ? null : c.scopeId, c.name);
}

function roomRow(c: CoreContext): TemplateResult {
  const { title } = contextMeta(c);
  const sessions = sessionsIn(c.scopeId);
  return html`<article
    class="project-row ${indexState.morph === c.scopeId ? "morph" : ""}"
    style=${contextTintStyle(c)}
  >
    <button
      class="project-row-open"
      type="button"
      aria-label=${`Open ${title}`}
      @click=${() => selectContext(c.scopeId)}
    ></button>
    ${contextTileTpl(c, 44)}
    <div class="project-row-main">
      <div class="project-row-title" dir="auto">${title}</div>
      <div class="project-row-sub">${rowSub(c)}</div>
    </div>
    ${latestTpl(c, sessions[0])}
    <div class="project-row-people">${groupAvatarStackTpl(c.project?.members ?? [myself()])}</div>
    <button class="btn project-row-chat" type="button" @click=${(event: Event) => startChat(event, c)}>
      ${icon(Plus, 14)}<span>New chat</span>
    </button>
  </article>`;
}

function slackRow(c: CoreContext): TemplateResult {
  const { title, glyph } = contextMeta(c);
  const meta = [c.sessionCount ? chatCount(c) : "", c.lastActivityAt ? `active ${relTime(c.lastActivityAt)}` : ""]
    .filter(Boolean)
    .join(" · ");
  return html`<button
    class="list-row project-slack-row ${indexState.morph === c.scopeId ? "morph" : ""}"
    type="button"
    @click=${() => selectContext(c.scopeId)}
  >
    <span class="project-slack-glyph">${icon(glyph, 14)}</span>
    <span class="list-row-title" dir="auto">${bareName(title)}</span>
    ${c.isPrivate ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 12)}</span>` : nothing}
    <span class="list-row-meta">
      ${c.kind === "group" ? groupAvatarStackTpl(c.groupMembers ?? [], "context-row-avatars") : nothing}
      <span>${meta || "Quiet"}</span>
    </span>
  </button>`;
}

function slackGroup(slack: CoreContext[], searching: boolean): TemplateResult | typeof nothing {
  if (!slack.length) return nothing;
  const active = slack.filter((c) => c.sessionCount > 0);
  const quiet = slack.filter((c) => c.sessionCount === 0);
  const showQuiet = searching || indexState.quietShown || !active.length;
  const shown = showQuiet ? [...active, ...quiet] : active;
  return html`<section class="list-group project-slack-group" aria-label="On Slack">
    <h2>On Slack</h2>
    <div class="list-rows">${shown.map(slackRow)}</div>
    ${
      quiet.length && active.length && !searching
        ? html`<button
            class="project-quiet-toggle"
            type="button"
            aria-expanded=${indexState.quietShown ? "true" : "false"}
            @click=${() => {
              indexState.quietShown = !indexState.quietShown;
              drawContexts();
            }}
          >
            ${icon(indexState.quietShown ? ChevronDown : ChevronRight, 13)}
            <span
              >${indexState.quietShown ? "Hide" : "Show"} ${quiet.length} quiet
              ${quiet.length === 1 ? "channel" : "channels"}</span
            >
          </button>`
        : nothing
    }
  </section>`;
}

function emptyNote(rooms: CoreContext[], slack: CoreContext[], searching: boolean): TemplateResult | typeof nothing {
  if (contextsState.loading && !contextsState.list.length) return nothing;
  if (searching && !rooms.length && !slack.length)
    return html`<div class="empty compact project-empty">Nothing matches “${indexState.query.trim()}”.</div>`;
  if (searching || indexState.creating || rooms.some((c) => c.project)) return nothing;
  return html`<div class="project-invite">
    <p>
      A project is a shared room: the people, the chats, the files and how the agent should work there, all in one
      place.
    </p>
    <button class="btn" type="button" @click=${openCreate}>
      ${icon(Plus, 14)}<span>Start your first project</span>
    </button>
  </div>`;
}

export function projectIndexTpl(): TemplateResult {
  const q = indexState.query.trim().toLowerCase();
  const matches = (c: CoreContext): boolean => !q || contextMeta(c).title.toLowerCase().includes(q);
  const visible = contextsState.list.filter(matches);
  const rooms = [
    ...visible.filter((c) => c.kind === "personal"),
    ...visible.filter((c) => c.project).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)),
  ];
  const slack = visible
    .filter((c) => c.kind !== "personal" && !c.project)
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  const status =
    contextsState.notice || (contextsState.loading && !contextsState.list.length ? "Loading projects…" : "");
  return html`<div class="project-page project-index">
    <div class="list-page-head">
      <h1 class="pane-title">Projects</h1>
      <div class="list-page-actions">
        <button class="btn primary list-page-action project-create-button" type="button" @click=${openCreate}>
          ${icon(Plus, 15)}<span>New project</span>
        </button>
      </div>
      <label class="list-search"
        >${icon(Search, 16)}<input
          data-focus-key="contexts-search"
          type="search"
          aria-label="Search projects"
          placeholder="Search projects…"
          .value=${live(indexState.query)}
          @input=${(event: InputEvent) => {
            indexState.query = (event.currentTarget as HTMLInputElement).value;
            drawContexts();
          }}
      /></label>
    </div>
    ${status ? html`<div class="status">${status}</div>` : nothing}
    <div class="project-roster">${indexState.creating ? createRow() : nothing}${rooms.map(roomRow)}</div>
    ${emptyNote(rooms, slack, Boolean(q))} ${slackGroup(slack, Boolean(q))}
  </div>`;
}
