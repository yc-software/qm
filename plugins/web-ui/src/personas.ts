import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { Bot, Building2, GitFork, KeyRound, MessageSquare, Pin, Plus, Share2, Sparkles, Trash2, X } from "lucide";
import "./bots.css";
import { api, ApiError, isSharedScopeId, type CoreSession, type ProjectIcon } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { listBackLink, listPageTpl } from "./list-page";
import { appState } from "./shell-state";
import { stopWatchingBots, watchBots } from "./bot-watch";
import { openPersonaChat, sendToNewChat } from "./bot-chat";
import { scopeGlyph, scopeTitle } from "./contexts";
import { renderList, sessionsState, sessionTitle, startNewChat } from "./sessions";
import { newChatDraftKey, saveDraft } from "./drafts";
import { deepLinkPath, parseDeepLink, UI_BASE } from "./deep-link";
import { renderSidebarTop, switchView } from "./shell";
import { openProjectIconPicker, projectIconTpl } from "./project-icon";
import { openShare } from "./share-dialog";
import { contextModelSection, loadContextModel, resetContextModel } from "./context-model";
import { loadPersonaSlack, personaSlackSection, resetPersonaSlack } from "./persona-slack";
import { can } from "./shell-state";
import { avatarTpl, menuSelect } from "./ui";
import { tip } from "./tooltip";
import { openSkillById } from "./skills";
import { cronTitle, openCronById } from "./crons";
import { cronScheduleSummary } from "./cron-format";
import {
  BOT_BG_COLORS,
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
import { openChannelPicker, openCredentialPicker, showNewPersonaForm } from "./bot-pickers";
import type { Flash, ManageField, PersonaDetail, PersonaGrant, PersonaRole, PersonaView } from "./bot-types";

const ROLE_LABELS: Record<PersonaRole, string> = { owner: "Owner", write: "Can edit", read: "Can chat" };
const ROLE_ORDER: PersonaRole[] = ["owner", "write", "read"];

export const personasState = { enabled: false, list: [] as PersonaView[] };

let loading = false;
let notice = "";
let query = "";
let busyId: string | null = null;
let pageHost: HTMLElement | null = null;
let refreshSeq = 0;
let viewSeq = 0;

const canEditPersona = (role: PersonaRole): boolean => role !== "read";
const canSharePersona = (role: PersonaRole): boolean => role === "owner";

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

function focusManageField(field: ManageField): void {
  requestAnimationFrame(() =>
    document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`.bot-manage [name=${field}]`)?.focus(),
  );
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
  if (pending) await openPersona(pending, "", { manage });
  else drawPersonasPage();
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
              onClick: () =>
                showNewPersonaForm(paneHost(), {
                  onBack: backToList,
                  onCreated: (created) => {
                    setPersonaList([...personasState.list.filter((p) => p.id !== created.id), created]);
                    void openPersona(created.id, "");
                  },
                }),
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
    drawPersonasPage,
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
  return html`
    <article class="bot-row" data-state=${status.state} style=${botTintStyle(persona)}>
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

let pendingPersonaId: string | null = null;
let pendingManage = false;

function manageRouteActive(): boolean {
  const route = parseDeepLink(UI_BASE, location.pathname, location.search);
  return route.view === "personas" && route.item !== null && route.sub === "manage";
}

export function openPersonaById(id: string): void {
  pendingPersonaId = id;
  pendingManage = manageRouteActive();
}

export function routePersonasHistory(personaId: string | null): void {
  if (appState.currentView !== "personas") return;
  if (personaId) void openPersona(personaId, "", { manage: manageRouteActive() });
  else drawPersonasPage();
}

function syncPersonaUrl(personaId: string | null, push = false, manage = false): void {
  if (appState.currentView !== "personas") return;
  const next = deepLinkPath(UI_BASE, "personas", null, null, personaId, manage ? "manage" : null);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

async function fetchPersona(id: string): Promise<PersonaDetail> {
  return (await api<{ persona: PersonaDetail }>(`/api/personas/${encodeURIComponent(id)}`)).persona;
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
    if (manage) showPersonaManage(persona, flash, opts.push);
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

const orgName = (): string => appState.me?.companyName?.trim() || "your organization";

function granteeLabel(scopeId: string): string {
  const [kind, ...rest] = scopeId.split(":");
  const ref = rest.join(":");
  if (kind === "personal") return ref === appState.me?.user ? "You" : ref;
  if (kind === "org") return `Everyone at ${orgName()}`;
  if (kind === "team") return `Team ${ref}`;
  return scopeId;
}

const isMe = (grant: Pick<PersonaGrant, "scopeId">): boolean => grant.scopeId === appState.me?.personalScope;

function grantLabel(grant: PersonaGrant): string {
  if (isMe(grant)) return "You";
  if (isSharedScopeId(grant.scopeId)) return scopeTitle(grant.scopeId, grant.label ?? null);
  return grant.label ?? granteeLabel(grant.scopeId);
}

const ROLE_HINTS: Record<PersonaRole, string> = {
  owner: "Manage access and credentials",
  write: "Change instructions and skills",
  read: "Chat with it",
};

function accessRowTpl(persona: PersonaDetail, grant: PersonaGrant, lastOwner: boolean): TemplateResult {
  const label = grantLabel(grant);
  const avatarName = isMe(grant) ? appState.me?.displayName || appState.me?.user || label : label;
  const editable = canSharePersona(persona.role) && !lastOwner;
  return html`<div class="permission-row project-member-row" data-scope=${grant.scopeId}>
    ${
      grant.scopeId.startsWith("org:")
        ? html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`
        : avatarTpl({ key: grant.scopeId, name: avatarName })
    }
    <span class="permission-person-label" dir="auto">${label}</span>
    ${
      editable
        ? html`<fieldset class="permission-control" ?disabled=${busyId !== null}>
            ${menuSelect({
              value: grant.role,
              ariaLabel: `Access for ${label}`,
              options: [
                ...ROLE_ORDER.map((role) => ({ value: role, label: ROLE_LABELS[role], description: ROLE_HINTS[role] })),
                { value: "none", label: "Remove access" },
              ],
              onSelect: (value) => void changeRole(persona, grant, value),
            })}
          </fieldset>`
        : html`<span class="permission-owner">${ROLE_LABELS[grant.role]}</span>`
    }
  </div>`;
}

function sectionTpl(
  title: string,
  actions: TemplateResult | typeof nothing,
  body: TemplateResult,
  hint?: string,
): TemplateResult {
  return html`<section class="persona-section">
    <div class="persona-section-head">
      <h3>${title}</h3>
      <div class="persona-section-actions">${actions}</div>
    </div>
    ${body} ${hint ? html`<div class="hint">${hint}</div>` : nothing}
  </section>`;
}

function emptyTpl(text: string): TemplateResult {
  return html`<div class="persona-empty hint">${text}</div>`;
}

function removableRow(
  glyph: TemplateResult,
  name: string,
  detail: string,
  removeLabel: string | null,
  onRemove: () => void,
  action: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  return html`<div class="persona-item">
    ${glyph}
    <span class="persona-item-text">
      <span class="persona-skill-name" dir="auto">${name}</span>
      ${detail ? html`<span class="hint" dir="auto">${detail}</span>` : nothing}
    </span>
    ${action}
    ${
      removeLabel
        ? html`<button class="chip-x persona-item-remove" type="button" aria-label=${removeLabel} @click=${onRemove}>
            ${icon(X, 14)}
          </button>`
        : nothing
    }
  </div>`;
}

function askPersona(persona: PersonaView, prompt: string): Promise<void> {
  return busy(persona, () => sendToNewChat(persona.id, prompt), `Couldn't start a chat with ${persona.name}.`);
}

function skillsSection(persona: PersonaDetail): TemplateResult {
  const actions = canEditPersona(persona.role)
    ? rowAction("New skill", Plus, () => void askPersona(persona, `Let's add a new skill to the Bot ${persona.name}`))
    : nothing;
  const body = persona.skills?.length
    ? html`<div class="persona-skill-list">
        ${persona.skills.map(
          (skill) =>
            html`<button class="persona-skill" type="button" @click=${() => openPersonaSkill(skill.id)}>
              <span class="persona-skill-name">${skill.name}</span>
              <span class="persona-skill-description hint" dir="auto">${skill.description}</span>
            </button>`,
        )}
      </div>`
    : emptyTpl("No skills yet.");
  return sectionTpl("Skills", actions, body);
}

function cronsSection(persona: PersonaDetail): TemplateResult {
  const body = persona.crons?.length
    ? html`<div class="persona-skill-list">
        ${persona.crons.map(
          (cron) =>
            html`<button class="persona-skill" type="button" @click=${() => openPersonaCron(cron.id)}>
              <span class="persona-skill-name" dir="auto">${cronTitle(cron)}</span>
              <span class="persona-skill-description hint"
                >${cronScheduleSummary(cron)}${cron.enabled ? "" : " · paused"}</span
              >
            </button>`,
        )}
      </div>`
    : emptyTpl("No crons yet.");
  return sectionTpl(
    "Crons",
    rowAction("New cron", Plus, () => void askPersona(persona, `Let's add a new cron to the Bot ${persona.name}`)),
    body,
    `A cron set up in a chat with ${persona.name} runs as ${persona.name}.`,
  );
}

function credentialsSection(persona: PersonaDetail, reload: (flash: Flash) => void): TemplateResult {
  const owner = canSharePersona(persona.role);
  const body = persona.credentials.length
    ? html`<div class="persona-skill-list">
        ${persona.credentials.map((credential) =>
          removableRow(
            html`<span class="persona-channel-glyph">${icon(KeyRound, 14)}</span>`,
            credential.service,
            credential.ownerId === appState.me?.user ? "Yours" : `From ${credential.ownerId}`,
            owner ? `Detach ${credential.service}` : null,
            () => void detachCredential(persona, credential, reload),
          ),
        )}
      </div>`
    : emptyTpl("None attached.");
  return sectionTpl(
    "Credentials",
    owner ? rowAction("Attach", Plus, () => void openCredentialPicker(persona, reload)) : nothing,
    body,
    `Everyone who can chat with ${persona.name} uses attached credentials through it, but never sees them.`,
  );
}

function channelsSection(persona: PersonaDetail): TemplateResult {
  const owner = canSharePersona(persona.role);
  const channels = persona.access.filter((grant) => isSharedScopeId(grant.scopeId));
  const list = channels.length
    ? html`<div class="persona-skill-list">
        ${channels.map((grant) =>
          removableRow(
            html`<span class="persona-channel-glyph"
              >${icon(scopeGlyph(grant.scopeId, grant.label ?? null), 14)}</span
            >`,
            grantLabel(grant),
            grant.pinned ? `Pinned: QM answers as ${persona.name} here` : "",
            owner ? `Remove ${grantLabel(grant)}` : null,
            () => void removeGrantee(persona, grant),
            owner
              ? html`<button
                  class="btn persona-action"
                  type="button"
                  ?disabled=${busyId !== null}
                  aria-pressed=${grant.pinned ? "true" : "false"}
                  @click=${() => void togglePin(persona, grant)}
                >
                  ${icon(Pin, 14)}<span>${grant.pinned ? "Unpin" : "Pin"}</span>
                </button>`
              : nothing,
          ),
        )}
      </div>`
    : emptyTpl("No channels or groups.");
  return sectionTpl(
    "Channels and groups",
    owner
      ? rowAction(
          "Add channel",
          Plus,
          () =>
            void openChannelPicker(persona, {
              fetchPersona,
              onAdded: (id, flash) => openPersona(id, flash, { manage: true }),
            }),
        )
      : nothing,
    list,
    `Members can use ${persona.name} here. Pin it to make it the default.`,
  );
}

function accessSection(persona: PersonaDetail): TemplateResult {
  const owner = canSharePersona(persona.role);
  const people = persona.access.filter((grant) => !isSharedScopeId(grant.scopeId));
  const owners = persona.access.filter((grant) => grant.role === "owner");
  return sectionTpl(
    "Who has access",
    owner ? rowAction("Add people", Plus, () => void sharePersona(persona)) : nothing,
    html`<div class="project-member-list persona-access-list">
      ${people.map((grant) => accessRowTpl(persona, grant, owners.length === 1 && grant.role === "owner"))}
    </div>`,
    owner
      ? undefined
      : `Only owners can change who has access: ask ${new Intl.ListFormat("en", { type: "disjunction" }).format(owners.map(grantLabel))}.`,
  );
}

async function saveAccess(
  persona: PersonaDetail,
  change: (access: PersonaGrant[]) => Array<Pick<PersonaGrant, "scopeId" | "role" | "pinned">>,
): Promise<boolean> {
  if (busyId) return false;
  busyId = persona.id;
  actionError = "";
  redrawDetail();
  try {
    const { access } = await fetchPersona(persona.id);
    await api(`/api/personas/${encodeURIComponent(persona.id)}/access`, {
      method: "PUT",
      body: JSON.stringify({
        access: change(access).map(({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) })),
      }),
    });
    busyId = null;
    return true;
  } catch (e) {
    busyId = null;
    showActionError(errMessage(e, "Couldn't save access."));
    return false;
  }
}

async function changeRole(persona: PersonaDetail, grant: PersonaGrant, value: string | null): Promise<void> {
  if (value === "none") return removeGrantee(persona, grant);
  const role = ROLE_ORDER.find((r) => r === value);
  if (!role || role === grant.role) return;
  if (isMe(grant) && !window.confirm(`Change your own role on ${persona.name} to ${ROLE_LABELS[role]}?`)) return;
  const saved = await saveAccess(persona, (access) =>
    access.map((g) => (g.scopeId === grant.scopeId ? { ...g, role } : g)),
  );
  if (saved) await openPersona(persona.id, "Access saved.");
}

async function togglePin(persona: PersonaDetail, grant: PersonaGrant): Promise<void> {
  const label = grantLabel(grant);
  const pinned = !grant.pinned;
  const saved = await saveAccess(persona, (access) =>
    access.map((g) => (g.scopeId === grant.scopeId ? { ...g, pinned } : g)),
  );
  if (saved) await openPersona(persona.id, pinned ? `Pinned in ${label}.` : `Unpinned from ${label}.`);
}

async function removeGrantee(persona: PersonaDetail, grant: PersonaGrant): Promise<void> {
  const label = grantLabel(grant);
  const question = isMe(grant)
    ? `Remove yourself from ${persona.name}? You may lose access to it.`
    : `Remove ${label} from ${persona.name}?`;
  if (!window.confirm(question)) return;
  if (!(await saveAccess(persona, (access) => access.filter((g) => g.scopeId !== grant.scopeId)))) return;
  if (isMe(grant)) backToList();
  else await openPersona(persona.id, `Removed ${label}.`);
}

async function detachCredential(
  persona: PersonaDetail,
  credential: PersonaDetail["credentials"][number],
  reload: (flash: string) => void,
): Promise<void> {
  if (!window.confirm(`Detach ${credential.service} from ${persona.name}?`)) return;
  try {
    await api(`/api/personas/${encodeURIComponent(persona.id)}/credentials/${encodeURIComponent(credential.grantId)}`, {
      method: "DELETE",
    });
    reload(`Detached ${credential.service}.`);
  } catch (e) {
    showActionError(errMessage(e, "Couldn't detach that credential."));
  }
}

let redrawDetail = () => {};
let actionError = "";

function showActionError(message: string): void {
  actionError = message;
  redrawDetail?.();
}

interface InlineManageState {
  name: string;
  description: string;
  instructions: string;
  icon: ProjectIcon | null;
  colorOpen: boolean;
  saveState: "idle" | "saving" | "saved";
  error: string;
  savedTimer: ReturnType<typeof setTimeout> | null;
}

function withIconBg(iconValue: ProjectIcon | null, bg: string | null): ProjectIcon | null {
  if (!bg) {
    if (!iconValue) return null;
    const { bg: _bg, ...rest } = iconValue;
    return rest;
  }
  const base: ProjectIcon = iconValue ?? { kind: "emoji", value: "✨" };
  return { ...base, bg };
}

function resizeInlineTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.max(140, el.scrollHeight)}px`;
}

function colorPopoverTpl(currentBg: string | undefined, onPick: (bg: string | null) => void): TemplateResult {
  return html`<div
    class="bot-color-popover"
    role="dialog"
    aria-label="Choose background color"
    @click=${(e: Event) => e.stopPropagation()}
  >
    <button type="button" class="bot-color-auto ${!currentBg ? "is-active" : ""}" @click=${() => onPick(null)}>
      Auto
    </button>
    <div class="bot-color-swatches">
      ${BOT_BG_COLORS.map(
        (c) =>
          html`<button
            type="button"
            class="bot-color-swatch ${currentBg === c.key ? "is-active" : ""}"
            style=${`--bot-hue:${c.hue};--bot-sat:${c.sat}`}
            title=${c.label}
            aria-label=${c.label}
            aria-pressed=${currentBg === c.key ? "true" : "false"}
            @click=${() => onPick(c.key)}
          ></button>`,
      )}
    </div>
  </div>`;
}

function showPersonaManage(persona: PersonaDetail, flash: Flash, push = false): void {
  const host = paneHost(persona.id, "manage");
  if (!host) return;
  syncPersonaUrl(persona.id, push, true);
  actionError = "";
  stopWatchingBots();
  const state: InlineManageState = {
    name: persona.name,
    description: persona.description,
    instructions: persona.instructions,
    icon: persona.icon ?? null,
    colorOpen: false,
    saveState: "idle",
    error: "",
    savedTimer: null,
  };
  const editable = canEditPersona(persona.role);
  const canManageSlack = persona.role === "owner" || can("admin") || can("owner");
  const reload = (message: Flash): void => void openPersona(persona.id, message);

  let dismissColors: (() => void) | null = null;
  const closeColors = (): void => {
    if (!state.colorOpen) return;
    state.colorOpen = false;
    dismissColors?.();
    dismissColors = null;
    draw();
  };
  const toggleColors = (e: Event): void => {
    e.stopPropagation();
    if (state.colorOpen) {
      closeColors();
      return;
    }
    state.colorOpen = true;
    draw();
    const onDocClick = (): void => closeColors();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") closeColors();
    };
    window.addEventListener("click", onDocClick);
    window.addEventListener("keydown", onKey);
    dismissColors = () => {
      window.removeEventListener("click", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  };

  const persist = async (patch: {
    name?: string;
    description?: string;
    instructions?: string;
    icon?: ProjectIcon | null;
  }): Promise<void> => {
    const nextName = (patch.name ?? state.name).trim();
    if (!nextName) {
      state.name = persona.name;
      state.error = "A name is required.";
      draw();
      return;
    }
    const body: Record<string, unknown> = {
      name: nextName,
      description: (patch.description ?? state.description).trim(),
      instructions: patch.instructions ?? state.instructions,
    };
    if ("icon" in patch) body.icon = patch.icon;
    state.saveState = "saving";
    state.error = "";
    if (state.savedTimer) {
      clearTimeout(state.savedTimer);
      state.savedTimer = null;
    }
    draw();
    try {
      const saved = await api<{ persona: PersonaView; slackIconWarning?: string }>(
        `/api/personas/${encodeURIComponent(persona.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(body),
        },
      );
      persona.name = saved.persona.name;
      persona.description = saved.persona.description;
      persona.instructions = saved.persona.instructions;
      persona.icon = saved.persona.icon;
      persona.version = saved.persona.version;
      state.name = saved.persona.name;
      state.description = saved.persona.description;
      state.instructions = saved.persona.instructions;
      state.icon = saved.persona.icon ?? null;
      setPersonaList([...personasState.list.filter((p) => p.id !== saved.persona.id), saved.persona]);
      if (saved.slackIconWarning) flash = iconNotice("Saved.", saved.persona, saved.slackIconWarning);
      state.saveState = "saved";
      state.savedTimer = setTimeout(() => {
        state.saveState = "idle";
        draw();
      }, 2200);
      draw();
    } catch (err) {
      state.error = errMessage(err, "Couldn't save this bot.");
      state.saveState = "idle";
      draw();
    }
  };

  const pickIcon = (e: Event): void => {
    e.stopPropagation();
    closeColors();
    openProjectIconPicker({
      anchor: e.currentTarget as HTMLElement,
      current: state.icon ?? undefined,
      onPick: async (value) => {
        const next = value && state.icon?.bg ? { ...value, bg: state.icon.bg } : value;
        state.icon = next;
        persona.icon = next ?? undefined;
        draw();
        await persist({ icon: next });
        return null;
      },
    });
  };

  const pickBg = (bg: string | null): void => {
    const next = withIconBg(state.icon, bg);
    state.icon = next;
    persona.icon = next ?? undefined;
    draw();
    void persist({ icon: next });
  };

  const onLineKey = (e: KeyboardEvent, revert: () => void): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      (e.currentTarget as HTMLElement).blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      revert();
      draw();
      (e.currentTarget as HTMLElement).blur();
    }
  };

  const onInstructionsKey = (e: KeyboardEvent): void => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (state.instructions !== persona.instructions) void persist({ instructions: state.instructions });
    }
  };

  const saveLabel = (): string => {
    if (state.saveState === "saving") return "Saving…";
    if (state.saveState === "saved") return "Saved";
    return "";
  };

  const draw = (): void => {
    const tint = botTintStyle({ id: persona.id, icon: state.icon });
    const statusLabel = saveLabel();
    render(
      html`<div class="bot-page persona-detail bot-manage">
        <div class="bot-manage-topbar">
          ${listBackLink(persona.name, () => void openPersona(persona.id, "", { push: true, manage: false }))}
          <div class="bot-manage-topbar-right">
            ${statusLabel ? html`<span class="bot-save-pill" role="status">${statusLabel}</span>` : nothing}
            <div class="persona-detail-actions">${personaActions(persona)}</div>
          </div>
        </div>
        <div
          class="bot-cover ${editable ? "is-editable" : ""} ${state.colorOpen ? "is-open" : ""}"
          style=${tint}
          @click=${editable ? toggleColors : nothing}
        >
          ${editable ? html`<span class="bot-cover-hint">Change color</span>` : nothing}
          ${state.colorOpen ? colorPopoverTpl(state.icon?.bg, pickBg) : nothing}
        </div>
        <div class="bot-notion-head">
          <div class="bot-manage-avatar-wrap">
            ${
              editable
                ? html`<button type="button" class="bot-manage-avatar-btn" aria-label="Change icon" @click=${pickIcon}>
                    ${botAvatarTpl({ id: persona.id, icon: state.icon }, 68)}
                  </button>`
                : botAvatarTpl({ id: persona.id, icon: state.icon }, 68)
            }
          </div>
          ${
            editable
              ? html`<input
                  name="name"
                  class="bot-inline-title"
                  autocomplete="off"
                  placeholder="Bot name"
                  aria-label="Bot name"
                  .value=${live(state.name)}
                  @input=${(e: Event) => {
                    state.name = (e.currentTarget as HTMLInputElement).value;
                  }}
                  @blur=${() => {
                    if (state.name.trim() !== persona.name) void persist({ name: state.name });
                  }}
                  @keydown=${(e: KeyboardEvent) =>
                    onLineKey(e, () => {
                      state.name = persona.name;
                    })}
                />`
              : html`<h1 class="bot-inline-title" dir="auto">${persona.name}</h1>`
          }
          ${
            editable
              ? html`<input
                  name="description"
                  class="bot-inline-desc"
                  autocomplete="off"
                  placeholder="Add a one-line description…"
                  aria-label="Description"
                  .value=${live(state.description)}
                  @input=${(e: Event) => {
                    state.description = (e.currentTarget as HTMLInputElement).value;
                  }}
                  @blur=${() => {
                    if (state.description.trim() !== persona.description)
                      void persist({ description: state.description });
                  }}
                  @keydown=${(e: KeyboardEvent) =>
                    onLineKey(e, () => {
                      state.description = persona.description;
                    })}
                />`
              : html`${persona.description ? html`<div class="bot-inline-desc" dir="auto">${persona.description}</div>` : nothing}`
          }
        </div>
        ${flash ? html`<div class="action-notice" role="status">${flash}</div>` : nothing}
        ${state.error ? html`<div class="form-error persona-action-error" role="alert">${state.error}</div>` : nothing}
        ${actionError ? html`<div class="form-error persona-action-error" role="alert">${actionError}</div>` : nothing}
        <section class="bot-notion-body">
          <div class="bot-notion-body-label">
            <span>Instructions</span>
            ${editable ? html`<span class="bot-notion-body-hint">Click to edit · saves automatically</span>` : nothing}
          </div>
          ${
            editable
              ? html`<textarea
                  name="instructions"
                  class="bot-inline-instructions"
                  rows="6"
                  placeholder="Describe what this bot owns, how it works, and how it should sound…"
                  .value=${live(state.instructions)}
                  @input=${(e: Event) => {
                    const el = e.currentTarget as HTMLTextAreaElement;
                    state.instructions = el.value;
                    resizeInlineTextarea(el);
                  }}
                  @blur=${() => {
                    if (state.instructions !== persona.instructions) void persist({ instructions: state.instructions });
                  }}
                  @keydown=${onInstructionsKey}
                ></textarea>`
              : html`<div class="bot-inline-instructions is-readonly" dir="auto">${persona.instructions || "—"}</div>`
          }
        </section>
        <div class="bot-manage-grid">
          <div class="bot-manage-col">${channelsSection(persona)} ${accessSection(persona)}</div>
          <div class="bot-manage-col">
            ${editable ? contextModelSection(`persona:${persona.id}`) : nothing}
            ${canManageSlack ? personaSlackSection(persona.id, draw, (done, warning) => iconNotice(done, persona, warning)) : nothing}
            ${skillsSection(persona)} ${cronsSection(persona)} ${credentialsSection(persona, reload)}
          </div>
        </div>
        ${
          canSharePersona(persona.role)
            ? html`<div class="bot-danger">${rowAction("Delete bot", Trash2, () => void deletePersona(persona))}</div>`
            : nothing
        }
      </div>`,
      host,
    );
    resizeInlineTextarea(host.querySelector<HTMLTextAreaElement>(".bot-inline-instructions"));
  };
  redrawDetail = draw;
  draw();
  if (editable) void loadContextModel(`persona:${persona.id}`, draw);
  else resetContextModel();
  if (canManageSlack) void loadPersonaSlack(persona.id, draw);
  else resetPersonaSlack();
}

async function deletePersona(persona: PersonaView): Promise<void> {
  if (!window.confirm(`Delete ${persona.name}? Conversations using it will continue without it.`)) return;
  await busy(
    persona,
    async () => {
      await api(`/api/personas/${encodeURIComponent(persona.id)}`, { method: "DELETE", body: "{}" });
      setPersonaList(personasState.list.filter((p) => p.id !== persona.id));
      notice = "";
      drawPersonasPage();
    },
    `Couldn't delete ${persona.name}.`,
  );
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
