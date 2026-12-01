import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import {
  ArrowUp,
  Bot,
  Building2,
  GitFork,
  Hash,
  KeyRound,
  Lock,
  MessageSquare,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings2,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide";
import "./bots.css";
import { api, ApiError, isSharedScopeId, type CoreSession, type ProjectIcon } from "./core-bridge";
import { errMessage, swallow } from "../../chassis/src/errors";
import { icon } from "./icons";
import { listBackLink, listGroupsTpl, listPageTpl, listRowsTpl } from "./list-page";
import { appState } from "./shell-state";
import { stopWatchingBots, watchBots } from "./bot-watch";
import { composeKey, openPersonaChat, sendToNewChat } from "./bot-chat";
import { scopeGlyph, scopeTitle } from "./contexts";
import { openSession, renderList, sessionsState, sessionTitle, startNewChat } from "./sessions";
import { clearDraft, newChatDraftKey, saveDraft, storedDraft } from "./drafts";
import { composerInput, resizeComposerInput } from "./composer-input";
import { isTouch } from "./viewport";
import { deepLinkPath, parseDeepLink, UI_BASE } from "./deep-link";
import { renderSidebarTop, switchView } from "./shell";
import { openProjectIconPicker, projectIconTpl } from "./project-icon";
import { openShare } from "./share-dialog";
import { contextModelSection, loadContextModel, resetContextModel } from "./context-model";
import { loadPersonaSlack, personaSlackSection, resetPersonaSlack } from "./persona-slack";
import { can } from "./shell-state";
import { peopleResults, type DirectoryMatch } from "./people-results";
import { avatarTpl, menuSelect, workingWave } from "./ui";
import { tip } from "./tooltip";
import { openSkillById, startSkillCreateIn } from "./skills";
import { cronTitle, openCronById } from "./crons";
import { cronScheduleSummary } from "./cron-format";
import { historySectionTpl } from "./persona-history";
import {
  BOT_BG_COLORS,
  BOT_STATE_LABELS,
  botAvatarTpl,
  botTintStyle,
  botStatus,
  botStatusText,
  botStatusTpl,
  compareBotStatus,
  elapsedLabel,
  type BotCron,
  type BotState,
  type BotStatus,
} from "./bot-presence";
import { relTime } from "./ui";
import { activityOf } from "./session-list";

type PersonaRole = "owner" | "write" | "read";

interface PersonaView {
  id: string;
  name: string;
  description: string;
  instructions: string;
  icon?: ProjectIcon;
  createdBy: string;
  createdAt: number | string;
  updatedAt: number | string;
  version: number;
  role: PersonaRole;
  crons?: BotCron[];
}

interface OwnCredential {
  id: string;
  service: string;
  accountLabel?: string;
}

interface PersonaGrant {
  scopeId: string;
  role: PersonaRole;
  grantedBy?: string;
  grantedAt?: number | string;
  label?: string;
  personasEnabled: boolean;
  pinned?: boolean;
}

interface PersonaDetail extends PersonaView {
  access: PersonaGrant[];
  credentials: Array<{ grantId: string; service: string; ownerId: string }>;
  skills?: Array<{ id: string; name: string; description: string }>;
}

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
  return personaIconTpl(personaById(personaId)?.icon, size);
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

type ManageField = "description" | "instructions";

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
  resetPicker();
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
            action: { label: "New bot", onClick: showNewPersonaForm },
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
    ${
      canSharePersona(persona.role)
        ? rowAction("Share", Share2, () => {
            void openShare(
              { type: "bot", id: persona.id, title: persona.name, owner: personaOwnerScope(persona) },
              {
                onChange: () => {
                  const host = appState.mainEl?.firstElementChild as HTMLElement | null;
                  if (host?.dataset.persona === persona.id)
                    void openPersona(persona.id, "", { manage: host.dataset.mode === "manage" });
                },
              },
            );
          })
        : nothing
    }
  `;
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

function forkPersona(persona: PersonaView): void {
  saveDraft(newChatDraftKey(appState.me?.user), `Fork the ${persona.name} bot for me.`);
  switchView("chats");
  startNewChat();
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
  return route.view === "personas" && route.item !== null && location.pathname.endsWith(`/${route.item}/manage`);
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
  const next = `${deepLinkPath(UI_BASE, "personas", null, null, personaId)}${personaId && manage ? "/manage" : ""}`;
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

async function fetchPersona(id: string): Promise<PersonaDetail> {
  return (await api<{ persona: PersonaDetail }>(`/api/personas/${encodeURIComponent(id)}`)).persona;
}

async function openPersona(id: string, flash = "", opts: { push?: boolean; manage?: boolean } = {}): Promise<void> {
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
    else showPersonaDetail(persona, flash, opts.push);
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

const LAST_OWNER = "The only owner. Make someone else an owner before changing this.";

function flagOffNote(grant: PersonaGrant): string {
  return grant.scopeId.startsWith("personal:")
    ? "Can't use bots until an admin turns on the Bots feature flag for them in Admin → Customize → Feature flags."
    : "Bots is off for the organization, so only people with the flag on can use this. An admin can turn it on for everyone in Admin → Customize → Feature flags.";
}

function accessRowTpl(persona: PersonaDetail, grant: PersonaGrant, lastOwner: boolean): TemplateResult {
  const label = grantLabel(grant);
  const manage = canSharePersona(persona.role);
  const blocked = manage && lastOwner ? { disabledHint: LAST_OWNER } : {};
  return html`<div class="permission-row project-member-row" data-scope=${grant.scopeId}>
    ${
      grant.scopeId.startsWith("org:")
        ? html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`
        : avatarTpl({ key: grant.scopeId, name: label })
    }
    <span class="permission-person-label" dir="auto"
      >${label}${manage && lastOwner ? html`<small>${LAST_OWNER}</small>` : nothing}${
        grant.personasEnabled ? nothing : html`<small>${flagOffNote(grant)}</small>`
      }</span
    >
    ${
      manage
        ? html`<fieldset class="permission-control" ?disabled=${busyId !== null}>
            ${menuSelect({
              value: grant.role,
              ariaLabel: `Access for ${label}`,
              options: [
                ...ROLE_ORDER.map((role) => ({
                  value: role,
                  label: ROLE_LABELS[role],
                  ...(role === "owner" ? {} : blocked),
                })),
                { value: "none", label: "Remove access", ...blocked },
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

function skillsSection(persona: PersonaDetail): TemplateResult {
  const scopeId = `persona:${persona.id}`;
  const actions = canEditPersona(persona.role)
    ? html`${rowAction("New skill", Plus, () => startSkillCreateIn(scopeId, persona.name))}
      ${rowAction(
        "Ask QM",
        Sparkles,
        () => void chatWithPersona(persona, `Write a skill for the ${persona.name} bot that `),
      )}`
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
    rowAction("New cron", Plus, () => void chatWithPersona(persona, "Set up a cron that ")),
    body,
    `A cron set up in a chat with ${persona.name} runs as ${persona.name}.`,
  );
}

function credentialsSection(persona: PersonaDetail, reload: (flash: string) => void): TemplateResult {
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
  const flagNotes = new Set(channels.filter((grant) => !grant.personasEnabled).map(flagOffNote));
  const flagNote = [...flagNotes].map((note) => html`<p class="permission-note">${note}</p>`);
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
    owner ? rowAction("Add channel", Plus, () => void openGranteePicker(persona.id, "channels")) : nothing,
    html`${list}${flagNote}${granteePickerTpl(persona, "channels")}`,
    `People in these channels and groups can ask QM to use ${persona.name} in a thread there; they can't edit ${persona.name}. Pin it in one to make every conversation there ${persona.name}; in Slack it posts under its name and icon. Pinned channels and groups share one memory: what QM remembers in one, it recalls wherever ${persona.name} is used.`,
  );
}

function accessSection(persona: PersonaDetail): TemplateResult {
  const owner = canSharePersona(persona.role);
  const people = persona.access.filter((grant) => !isSharedScopeId(grant.scopeId));
  const owners = persona.access.filter((grant) => grant.role === "owner");
  return sectionTpl(
    "Who has access",
    owner ? rowAction("Add people", Plus, () => void openGranteePicker(persona.id, "people")) : nothing,
    html`<div class="project-member-list persona-access-list">
        ${people.map((grant) => accessRowTpl(persona, grant, owners.length === 1 && grant.role === "owner"))}
      </div>
      ${granteePickerTpl(persona, "people")}`,
    owner
      ? "Owners manage access and credentials, editors change its instructions and skills, and everyone else can chat with it."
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
  clearTimeout(pickerTimer);
  pickerSeq++;
  if (picker) picker.searching = false;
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

async function addGrantee(persona: PersonaDetail, scopeId: string, label: string): Promise<void> {
  const added = await saveAccess(persona, (access) =>
    access.some((grant) => grant.scopeId === scopeId) ? access : [...access, { scopeId, role: "read" }],
  );
  if (!added) return;
  if (picker) Object.assign(picker, { query: "", people: [], channels: [], searched: false, error: "" });
  await openPersona(persona.id, `Added ${label}.`);
  focusPicker();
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

async function openCredentialPicker(persona: PersonaDetail, reload: (flash: string) => void): Promise<void> {
  const heading = `Attach a credential to ${persona.name}`;
  const intro = "Pick one of your own. You can detach it any time.";
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog persona-picker-dialog";
  dialog.setAttribute("aria-label", heading);
  document.body.append(dialog);
  const close = () => {
    dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  let credentials: OwnCredential[] | null = null;
  let error = "";
  let busyNow = false;
  const attached = new Set(persona.credentials.filter((c) => c.ownerId === appState.me?.user).map((c) => c.service));
  const attach = async (credential: OwnCredential) => {
    if (busyNow) return;
    busyNow = true;
    draw();
    try {
      await api(`/api/personas/${encodeURIComponent(persona.id)}/credentials`, {
        method: "POST",
        body: JSON.stringify({ credentialId: credential.id }),
      });
      close();
      reload(`Attached ${credential.service}.`);
    } catch (e) {
      error = errMessage(e, "Couldn't attach that credential.");
      busyNow = false;
      if (dialog.isConnected) draw();
    }
  };
  const credentialChoices = (): TemplateResult | TemplateResult[] => {
    if (credentials === null) return html`<p class="permission-note" role="status">Loading your credentials…</p>`;
    if (!credentials.length) return html`<p class="permission-note">You have no saved credentials yet.</p>`;
    return credentials.map(
      (credential) =>
        html`<button
          class="project-member-result"
          type="button"
          ?disabled=${busyNow || attached.has(credential.service)}
          @click=${() => void attach(credential)}
        >
          <span class="persona-channel-glyph">${icon(KeyRound, 15)}</span>
          <span class="project-member-name" dir="auto"
            >${credential.service}${credential.accountLabel ? html` <span class="hint">${credential.accountLabel}</span>` : nothing}</span
          >${attached.has(credential.service) ? html`<span class="hint">Attached</span>` : icon(Plus, 15)}
        </button>`,
    );
  };
  const draw = () =>
    render(
      html`<div class="project-dialog-head">
          <div>
            <h2>${heading}</h2>
            <p>${intro}</p>
          </div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        <div class="project-member-results persona-picker-list">${credentialChoices()}</div>
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}`,
      dialog,
    );
  draw();
  dialog.showModal();
  try {
    const overview = await api<{ credentials?: OwnCredential[] }>("/api/keychain/overview");
    credentials = (overview.credentials ?? []).slice().sort((a, b) => a.service.localeCompare(b.service));
  } catch (e) {
    credentials = [];
    error = errMessage(e, "Couldn't load your credentials.");
  }
  if (dialog.isConnected) draw();
}

interface ChannelMatch {
  scopeId: string;
  channelId: string;
  name: string;
  isPrivate: boolean;
}

type PickerKind = "people" | "channels";

interface GranteePicker {
  personaId: string;
  kind: PickerKind;
  query: string;
  people: DirectoryMatch[];
  channels: ChannelMatch[];
  searching: boolean;
  searched: boolean;
  error: string;
}

let picker: GranteePicker | null = null;
let pickerSeq = 0;
let pickerTimer: ReturnType<typeof setTimeout> | undefined;
let redrawDetail: () => void = () => {};
let actionError = "";

function showActionError(message: string): void {
  actionError = message;
  redrawDetail();
}

function resetPicker(): void {
  clearTimeout(pickerTimer);
  pickerSeq++;
  picker = null;
}

function focusPicker(): void {
  document.querySelector<HTMLInputElement>("#persona-grantee-search")?.focus();
}

async function openGranteePicker(personaId: string, kind: PickerKind): Promise<void> {
  resetPicker();
  picker = { personaId, kind, query: "", people: [], channels: [], searching: false, searched: false, error: "" };
  if (shownMode(personaId) === "manage") redrawDetail();
  else await openPersona(personaId, "", { push: true, manage: true });
  focusPicker();
}

async function searchGrantees(): Promise<void> {
  const current = picker;
  if (!current) return;
  clearTimeout(pickerTimer);
  const seq = ++pickerSeq;
  const term = current.query.trim();
  Object.assign(current, { searching: Boolean(term), searched: false, error: "" });
  if (!term) Object.assign(current, { people: [], channels: [] });
  redrawDetail();
  if (!term) return;
  const q = encodeURIComponent(term);
  try {
    const found =
      current.kind === "people"
        ? { people: (await api<{ matches?: DirectoryMatch[] }>(`/api/directory/resolve?q=${q}`)).matches ?? [] }
        : { channels: (await api<{ channels?: ChannelMatch[] }>(`/api/directory/channels?q=${q}`)).channels ?? [] };
    if (seq !== pickerSeq) return;
    Object.assign(current, found, { searched: true });
  } catch (e) {
    if (seq !== pickerSeq) return;
    current.error = errMessage(e, "Couldn't search.");
  }
  current.searching = false;
  redrawDetail();
}

function granteePickerTpl(persona: PersonaDetail, kind: PickerKind): TemplateResult | typeof nothing {
  const current = picker;
  if (current?.personaId !== persona.id || current.kind !== kind || !canSharePersona(persona.role)) return nothing;
  const granted = new Set(persona.access.map((grant) => grant.scopeId));
  const people = current.people.filter((person) => !granted.has(person.scopeId));
  const channels = current.channels.filter((channel) => !granted.has(channel.scopeId));
  const orgScope = `org:${appState.me?.org ?? ""}`;
  const saving = busyId !== null;
  let status = current.error;
  if (current.searching) status = "Searching…";
  else if (!status && current.searched && !people.length && !channels.length)
    status = kind === "people" ? "No one else matches that." : "No other channels you're in match that.";
  return html`<form
    class="project-member-picker persona-grantee-picker"
    @submit=${(e: SubmitEvent) => {
      e.preventDefault();
      void searchGrantees();
    }}
  >
    <label for="persona-grantee-search">${kind === "people" ? "Add people" : "Add a Slack channel"}</label>
    <div class="project-member-search-row">
      ${icon(Search, 16)}
      <input
        id="persona-grantee-search"
        name="query"
        type="search"
        autocomplete="off"
        placeholder=${kind === "people" ? "Search by name or handle" : "Search channels you're in"}
        .value=${live(current.query)}
        ?disabled=${saving}
        @input=${(e: Event) => {
          current.query = (e.currentTarget as HTMLInputElement).value;
          clearTimeout(pickerTimer);
          pickerSeq++;
          pickerTimer = setTimeout(() => void searchGrantees(), 200);
        }}
      />
      <button
        class="project-icon-button"
        type="button"
        aria-label="Close"
        ${tip("Close")}
        @click=${() => {
          resetPicker();
          redrawDetail();
        }}
      >
        ${icon(X, 15)}
      </button>
    </div>
    ${
      kind === "people"
        ? peopleResults(people, saving, (person) => void addGrantee(persona, person.scopeId, person.displayName))
        : html`<div class="project-member-results">
            ${channels.map(
              (channel) =>
                html`<button
                  class="project-member-result"
                  type="button"
                  ?disabled=${saving}
                  @click=${() => void addGrantee(persona, channel.scopeId, `#${channel.name}`)}
                >
                  <span class="persona-channel-glyph">${icon(channel.isPrivate ? Lock : Hash, 15)}</span>
                  <span class="project-member-name" dir="auto">${channel.name}</span>${icon(Plus, 15)}
                </button>`,
            )}
          </div>`
    }
    <div class=${`project-member-status${current.error ? " error" : ""}`} aria-live="polite">${status}</div>
    ${
      kind === "people" && !granted.has(orgScope)
        ? html`<button
            class="btn persona-share-org"
            type="button"
            ?disabled=${saving}
            @click=${() => void addGrantee(persona, orgScope, granteeLabel(orgScope))}
          >
            ${icon(Building2, 15)}<span>Add everyone at ${orgName()}</span>
          </button>`
        : nothing
    }
  </form>`;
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

interface BotSuggestion {
  name: string;
  description: string;
  icon: ProjectIcon;
}

interface NewBotState {
  brief: string;
  name: string;
  description: string;
  icon: ProjectIcon | null;
  touched: { name: boolean; description: boolean; icon: boolean };
  suggesting: boolean;
  suggestedFor: string;
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
  error: string;
  saving: boolean;
}

const NEW_BOT_ICON: ProjectIcon = { kind: "emoji", value: "🤖" };
const SUGGEST_MIN_CHARS = 12;
const SUGGEST_DELAY_MS = 700;

async function suggestBot(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.suggestedFor) return;
  const seq = ++state.seq;
  state.suggesting = true;
  redraw();
  try {
    const got = await api<BotSuggestion>("/api/personas/suggest", {
      method: "POST",
      body: JSON.stringify({ brief }),
    });
    if (seq !== state.seq) return;
    if (!state.touched.name) state.name = got.name;
    if (!state.touched.description) state.description = got.description;
    if (!state.touched.icon) state.icon = got.icon;
    state.suggestedFor = brief;
  } catch (err) {
    swallow("bot suggestion", err);
  } finally {
    if (seq === state.seq) {
      state.suggesting = false;
      redraw();
    }
  }
}

function newBotFormTpl(state: NewBotState, redraw: () => void): TemplateResult {
  const queueSuggest = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => void suggestBot(state, redraw), SUGGEST_DELAY_MS);
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (state.saving) return;
    if (!state.brief.trim()) {
      state.error = "Say what the bot should do.";
      redraw();
      return;
    }
    if (!state.name.trim()) {
      if (state.timer) clearTimeout(state.timer);
      await suggestBot(state, redraw);
    }
    const name = state.name.trim();
    if (!name) {
      state.error = "A name is required.";
      redraw();
      return;
    }
    const body: Record<string, unknown> = {
      name,
      description: state.description.trim(),
      instructions: state.brief,
    };
    if (state.icon) body.icon = state.icon;
    state.saving = true;
    state.error = "";
    redraw();
    try {
      const saved = await api<{ persona: PersonaView }>("/api/personas", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setPersonaList([...personasState.list.filter((p) => p.id !== saved.persona.id), saved.persona]);
      await openPersona(saved.persona.id, "");
    } catch (err) {
      state.error = errMessage(err, "Couldn't save this bot.");
      state.saving = false;
      redraw();
    }
  };
  const pickIcon = (e: Event) =>
    openProjectIconPicker({
      anchor: e.currentTarget as HTMLElement,
      current: state.icon ?? NEW_BOT_ICON,
      onPick: async (value) => {
        state.icon = value;
        state.touched.icon = true;
        redraw();
        return null;
      },
    });
  const hint = state.suggesting ? "Suggesting…" : "";
  return html`
    <form class="resource-form persona-form new-bot-form" @submit=${submit}>
      <label
        >Give your new bot a job
        <textarea
          name="instructions"
          rows="6"
          placeholder="Every morning, check last night's CI runs and tell me which failures are new."
          .value=${state.brief}
          @input=${(e: Event) => {
            state.brief = (e.currentTarget as HTMLTextAreaElement).value;
            queueSuggest();
          }}
          @blur=${() => {
            if (state.timer) clearTimeout(state.timer);
            void suggestBot(state, redraw);
          }}
        ></textarea>
      </label>
      <div class="persona-form-identity">
        <button class="persona-icon-button" type="button" aria-label="Choose an icon" @click=${pickIcon}>
          ${personaIconTpl(state.icon ?? NEW_BOT_ICON, 22)}
        </button>
        <label class="persona-form-name"
          >Name
          <input
            name="name"
            autocomplete="off"
            .value=${state.name}
            @input=${(e: Event) => {
              state.name = (e.currentTarget as HTMLInputElement).value;
              state.touched.name = true;
            }}
          />
        </label>
      </div>
      <label
        >Description <span class="hint">(what it's for, in a line)</span>
        <input
          name="description"
          autocomplete="off"
          .value=${state.description}
          @input=${(e: Event) => {
            state.description = (e.currentTarget as HTMLInputElement).value;
            state.touched.description = true;
          }}
        />
      </label>
      <div class="new-bot-hint" aria-live="polite">${hint}</div>
      <div class="form-error" role="alert">${state.error}</div>
      <div class="actions">
        <button class="btn primary" type="submit" ?disabled=${state.saving}>
          ${state.saving ? "Saving…" : "Create bot"}
        </button>
      </div>
    </form>
  `;
}

function showNewPersonaForm(): void {
  const host = paneHost();
  if (!host) return;
  stopWatchingBots();
  resetContextModel();
  resetPersonaSlack();
  const state: NewBotState = {
    brief: "",
    name: "",
    description: "",
    icon: null,
    touched: { name: false, description: false, icon: false },
    suggesting: false,
    suggestedFor: "",
    seq: 0,
    timer: null,
    error: "",
    saving: false,
  };
  const draw = () => {
    if (!host.isConnected) return;
    render(
      html`<div class="bot-page persona-detail bot-manage">
        ${listBackLink("Bots", backToList)}
        <h1 class="pane-title">New bot</h1>
        <div class="bot-manage-grid">
          <div class="bot-manage-col">${newBotFormTpl(state, draw)}</div>
        </div>
      </div>`,
      host,
    );
  };
  draw();
  host.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')?.focus();
}

function statusTarget(status: BotStatus): (() => void) | null {
  const session = status.working[0] ?? status.waiting[0];
  if (session) return () => void openSession(session);
  const next = status.upcoming[0];
  if (next) return () => openPersonaCron(next.cron.id);
  const last = status.recent[0];
  return last ? () => void openSession(last) : null;
}

type BotRowState = "working" | "waiting" | "unread" | "idle";

interface BotRow {
  id: string;
  title: string;
  state: BotRowState;
  label: string;
  open: () => void;
}

function chatRowsOf(status: BotStatus, now = Date.now()): BotRow[] {
  const waiting = new Set(status.waiting);
  const working = [...status.working].sort((a, b) => activityOf(b) - activityOf(a));
  return [...working, ...status.recent].map((session) => {
    let state: BotRowState = "idle";
    let label = relTime(activityOf(session));
    if (session.working) {
      state = "working";
      label = elapsedLabel(session.workingSince ?? activityOf(session), now);
    } else if (waiting.has(session)) {
      state = "waiting";
      label = "Needs you";
    } else if (session.unread) state = "unread";
    return { id: session.id, title: sessionTitle(session), state, label, open: () => void openSession(session) };
  });
}

function botRowTpl(row: BotRow): TemplateResult {
  let mark: TemplateResult | typeof nothing = nothing;
  if (row.state === "working") mark = html`<span class="bot-chat-mark">${workingWave()}</span>`;
  else if (row.state !== "idle") mark = html`<span class="bot-chat-dot" aria-hidden="true"></span>`;
  return html`<button class="list-row bot-chat-row" type="button" data-state=${row.state} @click=${row.open}>
    <span class="list-row-title" dir="auto">${row.title}</span>
    <span class="list-row-meta bot-chat-meta">${mark}<span>${row.label}</span></span>
  </button>`;
}

const rowsKey = (rows: readonly BotRow[]): string =>
  rows.map((row) => `${row.id}|${row.title}|${row.state}|${row.label}`).join("\n");

function showPersonaDetail(persona: PersonaDetail, flash: string, push = false): void {
  const host = paneHost(persona.id, "chat");
  if (!host) return;
  const fresh = !host.hasChildNodes();
  syncPersonaUrl(persona.id, push);
  actionError = "";
  resetPicker();
  resetContextModel();
  resetPersonaSlack();
  const editable = canEditPersona(persona.role);
  const key = composeKey(persona.id);
  const compose = { draft: storedDraft(key), sending: false, error: "" };
  const manage = (field?: ManageField): void =>
    void openPersona(persona.id, "", { push: true, manage: true }).then(() => {
      if (field) focusManageField(field);
    });
  const send = async (): Promise<void> => {
    const text = compose.draft.trim();
    if (!text || compose.sending) return;
    Object.assign(compose, { sending: true, error: "" });
    draw();
    try {
      clearDraft(key);
      await sendToNewChat(persona.id, text);
    } catch (e) {
      saveDraft(key, compose.draft);
      Object.assign(compose, {
        sending: false,
        error: errMessage(e, `Couldn't start a chat with ${persona.name}.`),
      });
      if (host.isConnected) draw();
    }
  };
  const description = (): TemplateResult | typeof nothing => {
    if (!editable)
      return persona.description
        ? html`<p class="bot-head-description" dir="auto">${persona.description}</p>`
        : nothing;
    return html`<button
      class="bot-head-description ${persona.description ? "" : "empty"}"
      type="button"
      aria-label="Edit description"
      ${tip("Edit in bot settings")}
      @click=${() => manage("description")}
    >
      <span dir="auto">${persona.description || "Add a description"}</span>${icon(Pencil, 13)}
    </button>`;
  };
  const feed = (status: BotStatus): TemplateResult => {
    const chats = chatRowsOf(status);
    return html`<div class="bot-feed">
      ${listGroupsTpl([
        {
          label: "Chats",
          body: chats.length
            ? listRowsTpl(chats.map(botRowTpl))
            : html`<div class="bot-chat-empty">
                No chats with ${persona.name} yet. Send a message below to start one.
              </div>`,
        },
      ])}
    </div>`;
  };
  const composer = (): TemplateResult =>
    html`<div class="bot-compose">
      <form
        class="composer-wrap bot-composer"
        @submit=${(e: SubmitEvent) => {
          e.preventDefault();
          void send();
        }}
      >
        ${composerInput({
          value: compose.draft,
          placeholder: compose.sending ? "Starting chat…" : `Message ${persona.name}`,
          label: `Message ${persona.name}`,
          disabled: compose.sending,
          onInput: (e) => {
            const input = e.currentTarget as HTMLTextAreaElement;
            Object.assign(compose, { draft: input.value, error: "" });
            saveDraft(key, compose.draft);
            resizeComposerInput(input);
            draw();
          },
          onKeydown: (e) => {
            if (e.isComposing || e.keyCode === 229 || e.key !== "Enter" || e.shiftKey) return;
            e.preventDefault();
            void send();
          },
        })}
        <button
          class="send-btn"
          type="submit"
          aria-label="Send"
          ${tip("Send")}
          ?disabled=${compose.sending || !compose.draft.trim()}
        >
          ${icon(ArrowUp, 16)}
        </button>
        ${compose.error ? html`<div class="composer-error" role="alert">${compose.error}</div>` : nothing}
      </form>
    </div>`;
  const draw = (): void => {
    const status = statusOf(persona);
    render(
      html`<div class="bot-page persona-detail bot-detail">
        ${listBackLink("Bots", backToList)}
        <header class="bot-head" style=${botTintStyle(persona)}>
          ${botAvatarTpl(persona, 60, status.state)}
          <div class="bot-head-text">
            <div class="bot-head-top">
              <h1 class="pane-title bot-head-name" dir="auto">${persona.name}</h1>
              <button class="btn bot-head-manage" type="button" @click=${() => manage()}>
                ${icon(Settings2, 14)}<span>${editable ? "Manage" : "Details"}</span>
              </button>
            </div>
            ${description()}
            <div class="bot-head-status">${botStatusTpl(statusTextOf(status), status.state, statusTarget(status))}</div>
            ${status.note ? noteTpl(status.note) : nothing}
          </div>
        </header>
        ${flash ? html`<div class="action-notice" role="status">${flash}</div>` : nothing}
        ${actionError ? html`<div class="form-error persona-action-error" role="alert">${actionError}</div>` : nothing}
        ${feed(status)} ${composer()}
      </div>`,
      host,
    );
  };
  redrawDetail = draw;
  draw();
  watchBots(
    () => `${presenceKeyOf([persona])}\n${rowsKey(chatRowsOf(statusOf(persona)))}`,
    draw,
    async () => {
      persona.crons = (await fetchPersona(persona.id)).crons;
    },
    () => persona.crons ?? [],
  );
  const input = host.querySelector<HTMLTextAreaElement>(".bot-composer .composer-input");
  if (!input) return;
  if (compose.draft) resizeComposerInput(input);
  if (fresh && !isTouch()) input.focus({ preventScroll: true });
}

function showPersonaManage(persona: PersonaDetail, flash: string, push = false): void {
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
  const reload = (message: string): void => void openPersona(persona.id, message);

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
      const saved = await api<{ persona: PersonaView }>(`/api/personas/${encodeURIComponent(persona.id)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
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
          <div class="bot-notion-meta">
            Your role: ${ROLE_LABELS[persona.role]}${persona.version ? ` · version ${persona.version}` : ""}
          </div>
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
            ${canManageSlack ? personaSlackSection(persona.id, draw) : nothing} ${skillsSection(persona)}
            ${cronsSection(persona)} ${credentialsSection(persona, reload)}
            ${historySectionTpl({
              persona,
              canEdit: editable,
              action: rowAction,
              redraw: draw,
              restored: (updated, message) => {
                const view = updated as PersonaView;
                setPersonaList([...personasState.list.filter((p) => p.id !== view.id), view]);
                reload(message);
              },
              failed: showActionError,
            })}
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
