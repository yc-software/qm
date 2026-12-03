import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Bot, GitFork, MessageSquare, Share2, Sparkles } from "lucide";
import "./bots.css";
import { api, ApiError, type CoreSession, type ProjectIcon } from "./core-bridge";
import { errMessage, swallow } from "../../chassis/src/errors";
import { icon } from "./icons";
import { listBackLink, listPageTpl } from "./list-page";
import { appState, personasState } from "./shell-state";
import { watchBots } from "./bot-watch";
import { openPersonaChat, sendToNewChat } from "./bot-chat";
import { renderList, sessionsState, sessionTitle, startNewChat } from "./sessions";
import { botDropHandlers } from "./bot-drop";
import { newChatDraftKey, saveDraft } from "./drafts";
import { deepLinkPath, parseDeepLink, UI_BASE } from "./deep-link";
import { navigationInFlight } from "./url-history";
import { renderSidebarTop, switchView } from "./shell";
import { projectIconTpl } from "./project-icon";
import { openShare } from "./share-dialog";
import { resetContextModel } from "./context-model";
import { tip } from "./tooltip";
import { openSkillById } from "./skills";
import { cronTitle, openCronById } from "./crons";
import {
  BOT_STATE_LABELS,
  botAvatarTpl,
  botTintStyle,
  botStatus,
  botStatusText,
  botStatusTpl,
  compareBotStatus,
  type BotState,
  type BotStatus,
} from "./bot-presence";
import { showPersonaDetail } from "./bot-detail";
import { newBotQuery, showNewPersonaForm } from "./bot-new";
import type { WelcomeBot } from "../../chassis/src/suggested-activities.ts";
import { focusManageField, showPersonaManage, type ManageDeps } from "./bot-manage";
import {
  canEditPersona,
  canSharePersona,
  ROLE_LABELS,
  type Flash,
  type PersonaDetail,
  type PersonaView,
} from "./bot-types";

let loading = false;
let notice = "";
let query = "";
let busyId: string | null = null;
let redrawDetail = () => {};
let actionError = "";
let pageHost: HTMLElement | null = null;
let refreshSeq = 0;
let viewSeq = 0;

function setPersonaList(list: PersonaView[]): void {
  personasState.list = list;
  renderSidebarTop();
  renderList();
}

export function personaById(personaId: string | undefined): PersonaView | undefined {
  return personaId ? personasState.list.find((p) => p.id === personaId) : undefined;
}

export function personaGlyph(personaId: string, size: number): TemplateResult {
  const bot = personaById(personaId);
  return bot ? botAvatarTpl(bot, size) : personaIconTpl(null, size);
}

export function personaSeeds(): Array<{ scopeId: string; name: string; kind: "persona" }> {
  return personasState.list.map((p) => ({ scopeId: `persona:${p.id}`, name: p.name, kind: "persona" }));
}

function openPersonaSkill(skillId: string): void {
  openSkillById(skillId);
  switchView("skills");
}

function openPersonaCron(cronId: string): void {
  openCronById(cronId);
  switchView("crons");
}

export function viewPersona(personaId: string, focusEditor = false): void {
  switchView("personas");
  void openPersona(personaId, "", { manage: focusEditor }).then(() => {
    if (focusEditor) focusManageField("instructions");
  });
}

export function personaEditable(personaId: string): boolean {
  const persona = personaById(personaId);
  return persona ? canEditPersona(persona.role) : false;
}

export async function chatWithPersonaId(personaId: string): Promise<void> {
  const persona = personaById(personaId);
  if (persona) await chatWithPersona(persona);
}

function personaIconTpl(value: ProjectIcon | null | undefined, size = 18): TemplateResult {
  return projectIconTpl(value ?? undefined, size) ?? icon(Bot, size);
}

function isPersonasDisabled(e: unknown): boolean {
  return (
    e instanceof ApiError && e.status === 404 && (e.body as { error?: unknown } | null)?.error === "personas_disabled"
  );
}

export async function loadPersonas(): Promise<void> {
  const seq = ++refreshSeq;
  try {
    const r = await api<{ personas?: PersonaView[] }>("/api/personas");
    if (seq !== refreshSeq) return;
    personasState.enabled = true;
    setPersonaList(r.personas ?? []);
    notice = "";
  } catch (e) {
    if (seq !== refreshSeq) return;
    if (isPersonasDisabled(e)) {
      personasState.enabled = false;
      setPersonaList([]);
      notice = "";
      return;
    }
    notice = errMessage(e, "Couldn't load bots.");
  }
}

export async function renderPersonasPage(): Promise<void> {
  if (appState.currentView !== "personas") return;
  loading = true;
  drawPersonasPage();
  const seq = viewSeq;
  const pending = pendingPersonaId;
  const manage = pendingManage;
  pendingPersonaId = null;
  pendingManage = false;
  await loadPersonas();
  loading = false;
  if (seq !== viewSeq) return;
  rosterOrder = null;
  if (pending === NEW_BOT && personasState.enabled) showNewBot(pendingNewBot);
  else if (pending) await openPersona(pending, "", { manage });
  else drawPersonasPage();
}

function showNewBot(search: string, push = false): void {
  showNewPersonaForm(
    paneHost(),
    {
      onBack: backToList,
      onCreated: (created, kickoff) => {
        setPersonaList([...personasState.list.filter((p) => p.id !== created.id), created]);
        if (!kickoff) return void openPersona(created.id, "");
        sendToNewChat(created.id, kickoff).catch((err: unknown) => {
          swallow("bot first chat", err);
          void openPersona(created.id, "");
        });
      },
    },
    search,
  );
  const next = `${deepLinkPath(UI_BASE, "personas", null, null, NEW_BOT)}${search}`;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

export function openNewBot(bot: WelcomeBot): void {
  pendingPersonaId = NEW_BOT;
  pendingNewBot = newBotQuery({
    name: bot.name,
    emoji: bot.emoji,
    description: bot.mandate,
    brief: bot.prompt,
    jobs: bot.owns,
  });
  switchView("personas");
}

function backToList(): void {
  rosterOrder = null;
  drawPersonasPage();
  void loadPersonas().then(() => {
    rosterOrder = null;
    if (pageHost?.isConnected) drawPersonasPage();
  });
}

function statusOf(persona: Pick<PersonaView, "id" | "crons">): BotStatus {
  return botStatus(persona.id, sessionsState.list, persona.crons);
}

const statusTextOf = (status: BotStatus) => botStatusText(status, sessionTitle, cronTitle);

function presenceKeyOf(personas: readonly Pick<PersonaView, "id" | "crons">[]): string {
  return personas
    .map((persona) => {
      const status = statusOf(persona);
      const text = statusTextOf(status);
      return [
        persona.id,
        status.state,
        text.lead,
        text.subject,
        text.time,
        status.recent.map((s) => s.id).join(","),
        status.note?.at ?? "",
      ].join("|");
    })
    .join("\n");
}

function drawPersonasPage(): void {
  if (appState.currentView !== "personas" || !appState.mainEl) return;
  viewSeq++;
  syncPersonaUrl(null);
  resetContextModel();
  if (!pageHost || pageHost.parentElement !== appState.mainEl) {
    pageHost = document.createElement("div");
    pageHost.className = "pane personas-page";
    appState.mainEl.replaceChildren(pageHost);
  }
  const term = query.trim().toLowerCase();
  const rank = rosterRank();
  const visible = personasState.list
    .filter((persona) => !term || `${persona.name} ${persona.description}`.toLowerCase().includes(term))
    .map((persona) => ({ persona, status: statusOf(persona) }))
    .sort((a, b) => (rank.get(a.persona.id) ?? Infinity) - (rank.get(b.persona.id) ?? Infinity));
  let empty = "No bots yet. Create one to give QM a reusable role you can chat with anywhere.";
  if (loading && !personasState.list.length) empty = "Loading bots…";
  else if (!personasState.enabled) empty = "Bots aren't turned on for you.";
  else if (term && personasState.list.length) empty = "No bots match your search.";
  const rows = notice ? [html`<div class="action-notice" role="alert">${notice}</div>`] : [];
  if (visible.length)
    rows.push(
      html`<div class="bot-list">
        ${repeat(
          visible,
          ({ persona }) => persona.id,
          ({ persona, status }) => botRow(persona, status),
        )}
      </div>`,
    );
  render(
    listPageTpl({
      title: "Bots",
      ...(personasState.enabled
        ? {
            action: {
              label: "New bot",
              onClick: () => showNewBot("", true),
            },
            search: {
              value: query,
              placeholder: "Search bots",
              onInput: (value: string) => {
                query = value;
                drawPersonasPage();
              },
            },
          }
        : {}),
      filters: rosterSummary(personasState.list.map(statusOf)),
      rows,
      empty,
    }),
    pageHost,
  );
  watchBots(
    () => presenceKeyOf(personasState.list),
    () => {
      if (pageHost?.isConnected) drawPersonasPage();
    },
    loadPersonas,
    () => personasState.list.flatMap((persona) => persona.crons ?? []),
  );
}

let rosterOrder: string[] | null = null;
let rosterSettled = false;

function rosterRank(): Map<string, number> {
  const known = new Set(rosterOrder ?? []);
  if (!rosterOrder || !rosterSettled || personasState.list.some((persona) => !known.has(persona.id))) {
    rosterOrder = personasState.list
      .map((persona) => ({ persona, status: statusOf(persona) }))
      .sort((a, b) => compareBotStatus(a.status, b.status) || a.persona.name.localeCompare(b.persona.name))
      .map(({ persona }) => persona.id);
    rosterSettled = sessionsState.loaded;
  }
  return new Map(rosterOrder.map((id, index) => [id, index]));
}

function rosterSummary(statuses: readonly BotStatus[]): TemplateResult {
  const states: BotState[] = ["working", "waiting", "scheduled", "resting"];
  const counts = states
    .map((state) => ({ state, count: statuses.filter((status) => status.state === state).length }))
    .filter((entry) => entry.count);
  if (!counts.length) return html``;
  return html`<div class="bot-roster" aria-label="Bots by status">
    ${counts.map(
      ({ state, count }) =>
        html`<span class="bot-roster-item" data-state=${state}
          ><span class="bot-roster-dot" aria-hidden="true"></span
          ><b>${count}</b> ${BOT_STATE_LABELS[state].toLowerCase()}</span
        >`,
    )}
  </div>`;
}

function rowAction(label: string, glyph: Parameters<typeof icon>[0], run: () => void): TemplateResult {
  return html`<button class="btn persona-action" type="button" @click=${run}>
    ${icon(glyph, 14)}<span>${label}</span>
  </button>`;
}

function personaOwnerScope(persona: PersonaView): string {
  const detail = persona as Partial<PersonaDetail>;
  const ownerGrant = detail.access?.find((g) => g.role === "owner");
  if (ownerGrant) return ownerGrant.scopeId;
  if (persona.createdBy) return `personal:${persona.createdBy}`;
  return appState.me?.personalScope ?? "";
}

function personaActions(persona: PersonaView): TemplateResult {
  return html`
    ${rowAction("Fork", GitFork, () => forkPersona(persona))}
    ${canSharePersona(persona.role) ? rowAction("Share", Share2, () => void sharePersona(persona)) : nothing}
  `;
}

function sharePersona(persona: PersonaView): Promise<void> {
  return openShare(
    { type: "bot", id: persona.id, title: persona.name, owner: personaOwnerScope(persona) },
    {
      onChange: () => {
        const host = appState.mainEl?.firstElementChild as HTMLElement | null;
        if (host?.dataset.persona === persona.id)
          void openPersona(persona.id, "", { manage: host.dataset.mode === "manage" });
      },
    },
  );
}

function noteTpl(note: NonNullable<BotStatus["note"]>): TemplateResult {
  return html`<blockquote class="bot-note" dir="auto">
    <span class="bot-note-text">${note.text}</span>
  </blockquote>`;
}

function botRow(persona: PersonaView, status: BotStatus): TemplateResult {
  const drop = botDropHandlers(persona.id);
  return html`
    <article
      class="bot-row"
      data-state=${status.state}
      style=${botTintStyle(persona)}
      @dragenter=${drop.dragenter}
      @dragover=${drop.dragover}
      @dragleave=${drop.dragleave}
      @drop=${drop.drop}
    >
      <button
        class="bot-row-open"
        type="button"
        aria-label=${`Open ${persona.name}`}
        @click=${() => void openPersona(persona.id, "", { push: true })}
      ></button>
      ${botAvatarTpl(persona, 44, status.state)}
      <div class="bot-row-main">
        <div class="bot-row-name">
          <span class="bot-row-title" dir="auto">${persona.name}</span>
          ${persona.role === "owner" ? nothing : html`<span class="bot-row-role">${ROLE_LABELS[persona.role]}</span>`}
        </div>
        <p class="bot-row-description" dir="auto">${persona.description}</p>
      </div>
      <div class="bot-row-side">
        ${botStatusTpl(statusTextOf(status), status.state)} ${status.note ? noteTpl(status.note) : nothing}
      </div>
      <button class="btn bot-row-chat" type="button" @click=${() => void chatWithPersona(persona)}>
        ${icon(MessageSquare, 14)}<span>Chat</span>
      </button>
    </article>
  `;
}

async function busy(persona: PersonaView, work: () => Promise<void>, fallback: string): Promise<void> {
  if (busyId) return;
  busyId = persona.id;
  try {
    await work();
  } catch (e) {
    notice = errMessage(e, fallback);
    if (appState.currentView === "personas") drawPersonasPage();
  } finally {
    busyId = null;
  }
}

function chatWithPersona(persona: PersonaView, prompt = ""): Promise<void> {
  return busy(
    persona,
    async () => void (await openPersonaChat(persona.id, prompt)),
    `Couldn't start a chat with ${persona.name}.`,
  );
}

function askQm(prompt: string): void {
  saveDraft(newChatDraftKey(appState.me?.user), prompt);
  switchView("chats");
  startNewChat();
}

function forkPersona(persona: PersonaView): void {
  askQm(`Fork the ${persona.name} bot for me.`);
}

function iconNotice(done: string, persona: PersonaView, warning?: string): Flash {
  if (!warning) return done;
  const ask = () => askQm(`Fix the Slack app icon for the ${persona.name} bot. ${warning}`);
  return html`${done} ${warning} ${rowAction("Ask QM", Sparkles, ask)}`;
}

type DetailMode = "chat" | "manage";

function paneHost(personaId = "", mode: DetailMode = "chat"): HTMLElement | null {
  if (!appState.mainEl) return null;
  viewSeq++;
  const current = appState.mainEl.firstElementChild;
  if (
    personaId &&
    current instanceof HTMLElement &&
    current.dataset.persona === personaId &&
    current.dataset.mode === mode
  )
    return current;
  const host = document.createElement("div");
  host.className = personaId && mode === "chat" ? "pane bot-pane bot-pane-chat" : "pane bot-pane";
  host.dataset.persona = personaId;
  host.dataset.mode = mode;
  appState.mainEl.replaceChildren(host);
  return host;
}

function shownMode(personaId: string): DetailMode | null {
  const shown = appState.mainEl?.firstElementChild;
  if (!(shown instanceof HTMLElement) || shown.dataset.persona !== personaId) return null;
  return shown.dataset.mode === "manage" ? "manage" : "chat";
}

const NEW_BOT = "new";
let pendingPersonaId: string | null = null;
let pendingNewBot = "";
let pendingManage = false;

function manageRouteActive(): boolean {
  const route = parseDeepLink(UI_BASE, location.pathname, location.search);
  return route.view === "personas" && route.item !== null && route.sub === "manage";
}

export function openPersonaById(id: string): void {
  pendingPersonaId = id;
  pendingManage = manageRouteActive();
  pendingNewBot = id === NEW_BOT ? location.search : "";
}

export function routePersonasHistory(personaId: string | null): void {
  if (appState.currentView !== "personas") return;
  if (personaId === NEW_BOT) showNewBot(location.search);
  else if (personaId) void openPersona(personaId, "", { manage: manageRouteActive() });
  else drawPersonasPage();
}

function syncPersonaUrl(personaId: string | null, push = false, manage = false): void {
  if (appState.currentView !== "personas" || navigationInFlight()) return;
  const next = deepLinkPath(UI_BASE, "personas", null, null, personaId, manage ? "manage" : null);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

async function fetchPersona(id: string): Promise<PersonaDetail> {
  return (await api<{ persona: PersonaDetail }>(`/api/personas/${encodeURIComponent(id)}`)).persona;
}

function manageDeps(): ManageDeps {
  return {
    host: (personaId) => paneHost(personaId, "manage"),
    actionError: () => actionError,
    setActionError: (msg) => {
      actionError = msg;
      redrawDetail();
    },
    setRedraw: (draw) => {
      redrawDetail = draw;
    },
    syncUrl: (personaId, push) => syncPersonaUrl(personaId, push, true),
    openPersona,
    fetchPersona,
    updateList: (saved) => setPersonaList(personasState.list.map((p) => (p.id === saved.id ? saved : p))),
    removeFromList: (id) => setPersonaList(personasState.list.filter((p) => p.id !== id)),
    sharePersona,
    forkPersona,
    openSkill: openPersonaSkill,
    openCron: openPersonaCron,
    backToList,
    ownerScope: personaOwnerScope,
    iconNotice,
    setNotice: (msg) => {
      notice = msg;
    },
    personaIconTpl,
    busyId: () => busyId,
    setBusyId: (id) => {
      busyId = id;
    },
    busy,
    personaActions,
    redraw: () => redrawDetail(),
  };
}

async function openPersona(
  id: string,
  flash: Flash = "",
  opts: { push?: boolean; manage?: boolean } = {},
): Promise<void> {
  if (appState.currentView !== "personas") return;
  const manage = opts.manage ?? shownMode(id) === "manage";
  const host = paneHost(id, manage ? "manage" : "chat");
  if (host && !host.firstChild)
    render(
      html`<div class="bot-page persona-detail">
        ${listBackLink("Bots", backToList)}
        <p class="hint" role="status">Loading…</p>
      </div>`,
      host,
    );
  const seq = ++viewSeq;
  try {
    const persona = await fetchPersona(id);
    if (seq !== viewSeq || appState.currentView !== "personas") return;
    if (manage) showPersonaManage(manageDeps(), persona, flash, opts.push);
    else
      showPersonaDetail(persona, flash, Boolean(opts.push), {
        host: paneHost(persona.id, "chat"),
        canEdit: canEditPersona(persona.role),
        actionError: () => actionError,
        clearActionError: () => {
          actionError = "";
        },
        syncUrl: (personaId, push) => syncPersonaUrl(personaId, push),
        onBack: backToList,
        onManage: (personaId, field) =>
          void openPersona(personaId, "", { push: true, manage: true }).then(() => {
            if (field) focusManageField(field);
          }),
        onOpenCron: openPersonaCron,
        statusOf,
        statusTextOf,
        presenceKeyOf,
        noteTpl,
        fetchPersona,
        setRedraw: (draw) => {
          redrawDetail = draw;
        },
      });
  } catch (e) {
    if (seq !== viewSeq) return;
    notice = errMessage(e, "Couldn't open that bot.");
    drawPersonasPage();
  }
}

export function personaName(personaId: string): string {
  return personasState.list.find((p) => p.id === personaId)?.name ?? "Bot";
}

export function sessionPersonaChip(
  session: Pick<CoreSession, "id" | "personaId"> | null | undefined,
): TemplateResult | typeof nothing {
  const personaId = session?.personaId;
  if (!session?.id || !personaId) return nothing;
  const persona = personasState.list.find((p) => p.id === personaId);
  const name = personaName(personaId);
  const bot = { id: personaId, icon: persona?.icon };
  return html`<span class="session-persona-badge" style=${botTintStyle(bot)}>
    <button
      class="session-persona-open"
      type="button"
      aria-label=${`View ${name}`}
      ${tip(`Chatting as ${name}. Open bot`)}
      @pointerdown=${(e: Event) => e.stopPropagation()}
      @click=${(e: Event) => {
        e.stopPropagation();
        viewPersona(personaId);
      }}
    >
      ${botAvatarTpl(bot, 20)}<span dir="auto">${name}</span>
    </button>
  </span>`;
}
