import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Box, ChevronDown, Clock, Cpu, Hash, KeyRound, Pencil, Pin, Plus, Slack, Trash2, Users, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { isSharedScopeId, type ProjectIcon } from "./core-bridge";
import { api } from "./core-fetch";
import { listBackLink } from "./list-page";
import { openProjectIconPicker } from "./project-icon";
import { icon } from "./icons";
import { contextModelSection, contextModelSummary, loadContextModel, resetContextModel } from "./context-model";
import { loadPersonaSlack, personaSlackParts, resetPersonaSlack } from "./persona-slack";
import { sendToNewChat } from "./bot-chat";
import { BOT_BG_COLORS, botAvatarTpl } from "./bot-presence";
import { stopWatchingBots } from "./bot-watch";
import { openChannelPicker, openCredentialPicker, personaAccessRowTpl, updatePersonaAccess } from "./bot-pickers";
import { scopeGlyph } from "./contexts";
import { disambiguateScopeLabels, scopeIdentity } from "./share-dialog";
import { animateDetailsToggle } from "./details-motion";
import { appState, can } from "./shell-state";
import {
  canEditPersona,
  canSharePersona,
  cronScheduleLabel,
  cronTitle,
  ROLE_LABELS,
  ROLE_ORDER,
  type Flash,
  type ManageField,
  type PersonaDetail,
  type PersonaAction,
  type PersonaGrant,
  type PersonaView,
} from "./bot-types";
import { menuItemTpl, moreActionsMenuTpl } from "./ui";

function rowAction(label: string, glyph: Parameters<typeof icon>[0], run: () => void): TemplateResult {
  return html`<button type="button" class="link-button bot-link-action" @click=${run}>
    ${icon(glyph, 13)}<span>${label}</span>
  </button>`;
}

export interface ManageDeps {
  host: (personaId: string) => HTMLElement | null;
  actionError: () => string;
  setActionError: (msg: string) => void;
  setRedraw: (draw: () => void) => void;
  syncUrl: (personaId: string, push: boolean) => void;
  openPersona: (id: string, flash?: Flash, opts?: { push?: boolean; manage?: boolean }) => Promise<void>;
  fetchPersona: (id: string) => Promise<PersonaDetail>;
  updateList: (persona: PersonaView) => void;
  removeFromList: (id: string) => void;
  sharePersona: (persona: PersonaView) => Promise<void>;
  forkPersona: (persona: PersonaView) => void;
  openSkill: (skillId: string) => void;
  openCron: (cronId: string) => void;
  backToList: () => void;
  iconNotice: (done: string, persona: PersonaView, warning?: string) => Flash;
  setNotice: (msg: string) => void;
  personaIconTpl: (value: ProjectIcon | null | undefined, size?: number) => TemplateResult;
  busyId: () => string | null;
  setBusyId: (id: string | null) => void;
  busy: (persona: PersonaView, work: () => Promise<void>, fallback: string) => Promise<void>;
  actionsOf: (persona: PersonaView) => PersonaAction[];
  redraw: () => void;
}

let depsRef: ManageDeps | null = null;
const unfinishedSaves = new Map<string, Promise<void>>();
export const personaSaves = (personaId: string): Promise<void> | undefined => unfinishedSaves.get(personaId);
const md = (): ManageDeps => depsRef!;
let openSections = { personaId: "", titles: new Set<string>() };

export function focusManageField(field: ManageField): void {
  const selector = field === "description" ? ".bot-inline-desc" : ".bot-inline-instructions";
  const el = document.querySelector<HTMLTextAreaElement>(selector);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.focus();
}

const isMe = (grant: Pick<PersonaGrant, "scopeId">): boolean =>
  grant.scopeId === appState.me?.personalScope ||
  (grant.scopeId.startsWith("personal:") && grant.scopeId.slice("personal:".length) === appState.me?.user);

function grantLabel(grant: PersonaGrant): string {
  return isMe(grant) ? "You" : scopeIdentity(grant.scopeId, grant.label).label;
}

function accessRowTpl(
  persona: PersonaDetail,
  grant: PersonaGrant,
  lastOwner: boolean,
  shownByScope: ReadonlyMap<string, string>,
): TemplateResult {
  const { avatar } = scopeIdentity(grant.scopeId, grant.label);
  const label = shownByScope.get(grant.scopeId) ?? grantLabel(grant);
  return personaAccessRowTpl({
    scopeId: grant.scopeId,
    label,
    avatar: isMe(grant) ? undefined : avatar,
    avatarName: isMe(grant) ? appState.me?.displayName || appState.me?.user || label : label,
    role: grant.role,
    editable: canSharePersona(persona.role) && !lastOwner,
    disabled: md().busyId() !== null,
    onSelect: (value) => void changeRole(persona, grant, value),
  });
}

function sectionTpl(
  glyph: Parameters<typeof icon>[0],
  title: string,
  summary: string,
  actions: TemplateResult | typeof nothing,
  body: TemplateResult,
  hint?: string,
): TemplateResult {
  const { titles } = openSections;
  return html`<details
    class="persona-section"
    ?open=${titles.has(title)}
    @toggle=${(e: Event) => {
      if ((e.currentTarget as HTMLDetailsElement).open) titles.add(title);
      else titles.delete(title);
    }}
  >
    <summary class="persona-section-head" @click=${animateDetailsToggle}>
      <span class="persona-section-glyph">${icon(glyph, 16)}</span>
      <h3>${title}</h3>
      <span class="persona-section-summary" dir="auto">${summary}</span>
      ${icon(ChevronDown, 15)}
    </summary>
    <div class="persona-section-body">
      ${body} ${hint ? html`<div class="hint">${hint}</div>` : nothing}
      <div class="persona-section-actions">${actions}</div>
    </div>
  </details>`;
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
  return md().busy(persona, () => sendToNewChat(persona.id, prompt), `Couldn't start a chat with ${persona.name}.`);
}

function skillsSection(persona: PersonaDetail): TemplateResult {
  const actions = canEditPersona(persona.role)
    ? rowAction("New skill", Plus, () => void askPersona(persona, `Let's add a new skill to the Bot ${persona.name}`))
    : nothing;
  const body = persona.skills?.length
    ? html`<div class="persona-skill-list">
        ${persona.skills.map(
          (skill) =>
            html`<button class="persona-skill" type="button" @click=${() => md().openSkill(skill.id)}>
              <span class="persona-skill-name">${skill.name}</span>
              <span class="persona-skill-description hint" dir="auto">${skill.description}</span>
            </button>`,
        )}
      </div>`
    : emptyTpl("No skills yet.");
  const names = (persona.skills ?? []).map((skill) => skill.name);
  return sectionTpl(Box, "Skills", names.length ? `${names.length} · ${names.join(", ")}` : "None", actions, body);
}

function cronsSection(persona: PersonaDetail): TemplateResult {
  const body = persona.crons?.length
    ? html`<div class="persona-skill-list">
        ${persona.crons.map(
          (cron) =>
            html`<button class="persona-skill" type="button" @click=${() => md().openCron(cron.id)}>
              <span class="persona-skill-name" dir="auto">${cronTitle(cron)}</span>
              <span class="persona-skill-description hint">${cronScheduleLabel(cron)}</span>
            </button>`,
        )}
      </div>`
    : emptyTpl("No crons yet.");
  const crons = persona.crons ?? [];
  const paused = crons.filter((cron) => !cron.enabled).length;
  const on = crons.length - paused;
  return sectionTpl(
    Clock,
    "Crons",
    crons.length ? [on ? `${on} on` : "", paused ? `${paused} paused` : ""].filter(Boolean).join(", ") : "None",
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
    KeyRound,
    "Credentials",
    persona.credentials.map((credential) => credential.service).join(", ") || "None attached",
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
                  ?disabled=${md().busyId() !== null}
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
    Hash,
    "Channels and groups",
    channels.map(grantLabel).join(", ") || "None",
    owner
      ? rowAction(
          "Add channel",
          Plus,
          () =>
            void openChannelPicker(persona, {
              fetchPersona: md().fetchPersona,
              onAdded: (id, flash) => md().openPersona(id, flash, { manage: true }),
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
  const shownByScope = disambiguateScopeLabels(
    people.map((grant) => ({ scope: grant.scopeId, label: grantLabel(grant) })),
  );
  return sectionTpl(
    Users,
    "Who has access",
    people.map((grant) => shownByScope.get(grant.scopeId) ?? grantLabel(grant)).join(", "),
    rowAction(owner ? "Add people or bots" : "Add bots", Plus, () => void md().sharePersona(persona)),
    html`<div class="project-member-list persona-access-list">
      ${people.map((grant) => accessRowTpl(persona, grant, owners.length === 1 && grant.role === "owner", shownByScope))}
    </div>`,
    owner
      ? undefined
      : `For other access changes, ask ${new Intl.ListFormat("en", { type: "disjunction" }).format(owners.map(grantLabel))}.`,
  );
}

async function saveAccess(
  persona: PersonaDetail,
  change: (access: PersonaGrant[]) => PersonaGrant[],
): Promise<boolean> {
  if (md().busyId()) return false;
  md().setBusyId(persona.id);
  md().setActionError("");
  md().redraw();
  try {
    await updatePersonaAccess(persona.id, md().fetchPersona, change);
    md().setBusyId(null);
    return true;
  } catch (e) {
    md().setBusyId(null);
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
  if (saved) await md().openPersona(persona.id, "Access saved.");
}

async function togglePin(persona: PersonaDetail, grant: PersonaGrant): Promise<void> {
  const label = grantLabel(grant);
  const pinned = !grant.pinned;
  const saved = await saveAccess(persona, (access) =>
    access.map((g) => (g.scopeId === grant.scopeId ? { ...g, pinned } : g)),
  );
  if (saved) await md().openPersona(persona.id, pinned ? `Pinned in ${label}.` : `Unpinned from ${label}.`);
}

async function removeGrantee(persona: PersonaDetail, grant: PersonaGrant): Promise<void> {
  const label = grantLabel(grant);
  const question = isMe(grant)
    ? `Remove yourself from ${persona.name}? You may lose access to it.`
    : `Remove ${label} from ${persona.name}?`;
  if (!window.confirm(question)) return;
  if (!(await saveAccess(persona, (access) => access.filter((g) => g.scopeId !== grant.scopeId)))) return;
  if (isMe(grant)) md().backToList();
  else await md().openPersona(persona.id, `Removed ${label}.`);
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

function showActionError(message: string): void {
  md().setActionError(message);
}

interface Edits {
  name?: string;
  description?: string;
  instructions?: string;
  icon?: ProjectIcon | null;
}

interface InlineManageState {
  name: string;
  description: string;
  instructions: string;
  icon: ProjectIcon | null;
  lookOpen: boolean;
  instructionsOpen: boolean;
  error: string;
  saved: boolean;
  savedTimer?: ReturnType<typeof setTimeout>;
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

function lookPopoverTpl(
  currentBg: string | undefined,
  onPickIcon: (e: Event) => void,
  onPickBg: (bg: string | null) => void,
): TemplateResult {
  return html`<div
    class="bot-color-popover"
    role="dialog"
    aria-label="Icon and color"
    @click=${(e: Event) => e.stopPropagation()}
  >
    <div class="bot-look-row">
      <span class="bot-look-label">Icon</span>
      <button type="button" class="btn small" @click=${onPickIcon}>Choose an icon</button>
    </div>
    <span class="bot-look-label">Color</span>
    <div class="bot-color-swatches">
      <button type="button" class="bot-color-auto ${!currentBg ? "is-active" : ""}" @click=${() => onPickBg(null)}>
        Auto
      </button>
      ${BOT_BG_COLORS.map(
        (c) =>
          html`<button
            type="button"
            class="bot-color-swatch ${currentBg === c.key ? "is-active" : ""}"
            style=${`--bot-hue:${c.hue};--bot-sat:${c.sat}`}
            title=${c.label}
            aria-label=${c.label}
            aria-pressed=${currentBg === c.key ? "true" : "false"}
            @click=${() => onPickBg(c.key)}
          ></button>`,
      )}
    </div>
  </div>`;
}

export function showPersonaManage(deps: ManageDeps, persona: PersonaDetail, flash: Flash, push = false): void {
  depsRef = deps;
  const host = md().host(persona.id);
  if (!host) return;
  md().syncUrl(persona.id, push);
  md().setActionError("");
  stopWatchingBots();
  if (openSections.personaId !== persona.id) openSections = { personaId: persona.id, titles: new Set() };
  const state: InlineManageState = {
    name: persona.name,
    description: persona.description,
    instructions: persona.instructions,
    icon: persona.icon ?? null,
    lookOpen: false,
    instructionsOpen: false,
    error: "",
    saved: false,
  };
  const editable = canEditPersona(persona.role);
  const canManageSlack = persona.role === "owner" || can("admin") || can("owner");
  const reload = (message: Flash): void => void md().openPersona(persona.id, message);

  let dismissLook: (() => void) | null = null;
  const closeLook = (): void => {
    if (!state.lookOpen) return;
    state.lookOpen = false;
    dismissLook?.();
    dismissLook = null;
    draw();
  };
  const toggleLook = (e: Event): void => {
    e.stopPropagation();
    if (state.lookOpen) {
      closeLook();
      return;
    }
    state.lookOpen = true;
    draw();
    const onDocClick = (): void => closeLook();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") closeLook();
    };
    window.addEventListener("click", onDocClick);
    window.addEventListener("keydown", onKey);
    dismissLook = () => {
      window.removeEventListener("click", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  };

  const sending: { turn: number; body: Edits }[] = [];
  const landed: { [K in keyof Edits]?: { version: number; turn: number } } = {};
  const overtaken = new Set<keyof Edits>();
  const opened = persona.version;
  let turns = 0;

  const submitted = (): Required<Edits> => {
    const onItsWay = {
      name: persona.name,
      description: persona.description,
      instructions: persona.instructions,
      icon: persona.icon ?? null,
    };
    for (const { turn, body } of sending)
      for (const key of Object.keys(body) as (keyof Edits)[])
        if (turn > (landed[key]?.turn ?? 0)) Object.assign(onItsWay, { [key]: body[key] });
    return onItsWay;
  };

  const edited = (typed: string, stored: string): boolean => typed !== stored && typed.trim() !== stored;

  const unsent = (): Edits => {
    const onItsWay = submitted();
    const name = state.name.trim();
    const description = state.description.trim();
    return {
      ...(name && edited(state.name, onItsWay.name) ? { name } : {}),
      ...(edited(state.description, onItsWay.description) ? { description } : {}),
      ...(state.instructions !== onItsWay.instructions ? { instructions: state.instructions } : {}),
      ...(state.icon !== onItsWay.icon ? { icon: state.icon } : {}),
    };
  };

  const differs = (): boolean => !state.name.trim() || Object.keys(unsent()).length > 0;

  const saveError = (): string => {
    const edits = unsent();
    return state.error || ([...overtaken].some((key) => key in edits) ? "Couldn't save this bot." : "");
  };

  const save = (left?: keyof Edits): Promise<void> => {
    if (left) overtaken.delete(left);
    else overtaken.clear();
    const body = unsent();
    for (const key of overtaken) delete body[key];
    const work = send(body);
    if (!Object.keys(body).length) return work;
    const unfinished: Promise<void> = Promise.all([unfinishedSaves.get(persona.id), work]).then(() => {
      if (unfinishedSaves.get(persona.id) === unfinished) unfinishedSaves.delete(persona.id);
    });
    unfinishedSaves.set(persona.id, unfinished);
    return work;
  };

  const send = async (body: Edits): Promise<void> => {
    const keys = Object.keys(body) as (keyof Edits)[];
    if (!keys.length) return;
    const sent = { ...state };
    const flight = { turn: ++turns, body };
    const { turn } = flight;
    sending.push(flight);
    state.error = "";
    forgetSaved();
    draw();
    try {
      const saved = await api<{ persona: PersonaView; slackIconWarning?: string }>(
        `/api/personas/${encodeURIComponent(persona.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(body),
        },
      ).finally(() => sending.splice(sending.indexOf(flight), 1));
      const { version } = saved.persona;
      const isLatestWrite = (key: keyof Edits): boolean => {
        if (!(key in body)) return false;
        const last = landed[key] ?? { version: opened, turn: 0 };
        if ((version - last.version) * (turn - last.turn) < 0) overtaken.add(key);
        if ((version - last.version || turn - last.turn) < 0) return false;
        landed[key] = { version, turn };
        return true;
      };
      for (const key of ["name", "description", "instructions"] as const) {
        if (!isLatestWrite(key)) continue;
        persona[key] = saved.persona[key];
        if (state[key] === sent[key]) state[key] = saved.persona[key];
      }
      if (isLatestWrite("icon")) {
        persona.icon = saved.persona.icon;
        if (state.icon === sent.icon) state.icon = saved.persona.icon ?? null;
      }
      if (version >= persona.version) md().updateList(saved.persona);
      persona.version = Math.max(persona.version, version);
      if (saved.slackIconWarning) flash = md().iconNotice("Saved.", saved.persona, saved.slackIconWarning);
    } catch (err) {
      const unsaved = unsent();
      if (keys.some((key) => key in unsaved && turn > (landed[key]?.turn ?? 0)))
        state.error = errMessage(err, "Couldn't save this bot.");
      else swallow("web-ui: bot save overtaken by a newer save", err);
    }
    state.saved = !sending.length && !state.error && !differs();
    draw();
    if (state.saved)
      state.savedTimer = setTimeout(() => {
        forgetSaved();
        draw();
      }, 4000);
  };

  const saveName = (): void => {
    if (state.name.trim()) {
      void save("name");
      return;
    }
    state.name = submitted().name;
    state.error = "A name is required.";
    draw();
  };

  const pickIcon = (e: Event): void => {
    e.stopPropagation();
    closeLook();
    const anchor = host.querySelector<HTMLElement>(".bot-manage-avatar-btn");
    if (!anchor) return;
    openProjectIconPicker({
      anchor,
      current: state.icon ?? undefined,
      onPick: async (value) => {
        state.icon = value && state.icon?.bg ? { ...value, bg: state.icon.bg } : value;
        draw();
        await save("icon");
        return null;
      },
    });
  };

  const pickBg = (bg: string | null): void => {
    state.icon = withIconBg(state.icon, bg);
    draw();
    void save("icon");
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
      void save();
    }
  };

  const saveLabel = (): string => {
    if (differs()) return "Unsaved changes";
    if (sending.length) return "Saving…";
    return state.saved ? "Saved" : "";
  };

  const forgetSaved = (): void => {
    clearTimeout(state.savedTimer);
    state.saved = false;
  };

  const edit = (field: "name" | "description" | "instructions", value: string): void => {
    const shown = saveLabel();
    state[field] = value;
    forgetSaved();
    if (saveLabel() !== shown) draw();
  };

  const setInstructionsOpen = (open: boolean): void => {
    if (state.instructionsOpen === open) return;
    state.instructionsOpen = open;
    draw();
  };

  const instructionsBody = (): TemplateResult => {
    if (!editable)
      return html`<div class="bot-inline-instructions is-readonly" dir="auto">${persona.instructions || "—"}</div>`;
    return html`<textarea
      name="instructions"
      class="bot-inline-instructions"
      rows="6"
      placeholder="Describe what this bot owns, how it works, and how it should sound…"
      .value=${live(state.instructions)}
      @focus=${() => setInstructionsOpen(true)}
      @input=${(e: Event) => {
        const el = e.currentTarget as HTMLTextAreaElement;
        edit("instructions", el.value);
        resizeInlineTextarea(el);
      }}
      @blur=${() => void save("instructions")}
      @keydown=${onInstructionsKey}
    ></textarea>`;
  };

  const instructionsFoot = (): TemplateResult => {
    if (state.instructionsOpen)
      return html`<button
        class=${editable ? "btn small" : "link-button"}
        type="button"
        @click=${() => setInstructionsOpen(false)}
      >
        ${editable ? "Done" : "Show less"}
      </button>`;
    return html`<button
      class="link-button"
      type="button"
      @click=${() => {
        setInstructionsOpen(true);
        host.querySelector<HTMLTextAreaElement>("textarea.bot-inline-instructions")?.focus();
      }}
    >
      Show all
    </button>`;
  };

  const instructionsTpl = (): TemplateResult =>
    html`<section class="bot-instructions ${state.instructionsOpen ? "is-open" : ""}">
      <div class="bot-instructions-head">
        <h2>Instructions</h2>
        ${editable ? html`<span class="bot-instructions-hint">Click to edit · saves automatically</span>` : nothing}
      </div>
      ${instructionsBody()}
      <div class="bot-instructions-foot">${instructionsFoot()}</div>
    </section>`;

  const avatar = (): TemplateResult => botAvatarTpl({ id: persona.id, icon: state.icon }, 64);

  const draw = (): void => {
    const statusLabel = saveLabel();
    const slack = canManageSlack
      ? personaSlackParts(persona.id, draw, (done, warning) => md().iconNotice(done, persona, warning))
      : null;
    const modelScope = `persona:${persona.id}`;
    render(
      html`<div class="bot-page persona-detail bot-manage bot-edit">
        <div class="bot-manage-topbar">
          ${listBackLink(persona.name, () => void md().openPersona(persona.id, "", { push: true, manage: false }))}
          <div class="bot-manage-topbar-right">
            ${statusLabel ? html`<span class="bot-save-pill" role="status">${statusLabel}</span>` : nothing}
            ${moreActionsMenuTpl(
              md()
                .actionsOf(persona)
                .map(({ glyph, label, run }) => menuItemTpl(glyph, label, run)),
              "bot-more",
            )}
          </div>
        </div>
        <header class="bot-edit-head">
          <div class="bot-look">
            ${
              editable
                ? html`<button
                    type="button"
                    class="bot-manage-avatar-btn"
                    aria-label="Change icon and color"
                    aria-expanded=${state.lookOpen ? "true" : "false"}
                    @click=${toggleLook}
                  >
                    ${avatar()}<span class="bot-look-badge" aria-hidden="true">${icon(Pencil, 11)}</span>
                  </button>`
                : avatar()
            }
            ${state.lookOpen ? lookPopoverTpl(state.icon?.bg, pickIcon, pickBg) : nothing}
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
                  @input=${(e: Event) => edit("name", (e.currentTarget as HTMLInputElement).value)}
                  @blur=${saveName}
                  @keydown=${(e: KeyboardEvent) =>
                    onLineKey(e, () => {
                      state.name = submitted().name;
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
                  @input=${(e: Event) => edit("description", (e.currentTarget as HTMLInputElement).value)}
                  @blur=${() => void save("description")}
                  @keydown=${(e: KeyboardEvent) =>
                    onLineKey(e, () => {
                      state.description = submitted().description;
                    })}
                />`
              : html`${persona.description ? html`<div class="bot-inline-desc" dir="auto">${persona.description}</div>` : nothing}`
          }
        </header>
        ${flash ? html`<div class="action-notice" role="status">${flash}</div>` : nothing}
        ${saveError() ? html`<div class="form-error persona-action-error" role="alert">${saveError()}</div>` : nothing}
        ${md().actionError() ? html`<div class="form-error persona-action-error" role="alert">${md().actionError()}</div>` : nothing}
        ${instructionsTpl()}
        <h2 class="bot-manage-group">What it can do</h2>
        ${
          editable
            ? sectionTpl(
                Cpu,
                "Model",
                contextModelSummary(modelScope),
                nothing,
                html`${contextModelSection(modelScope)}`,
              )
            : nothing
        }
        ${skillsSection(persona)} ${cronsSection(persona)} ${credentialsSection(persona, reload)}
        <h2 class="bot-manage-group">Who can use it, and where</h2>
        ${accessSection(persona)} ${channelsSection(persona)}
        ${slack ? sectionTpl(Slack, "Slack app", slack.summary, slack.action, slack.body) : nothing}
        ${
          canSharePersona(persona.role)
            ? html`<div class="bot-danger">${rowAction("Delete bot", Trash2, () => void deletePersona(persona))}</div>`
            : nothing
        }
      </div>`,
      host,
    );
    resizeInlineTextarea(host.querySelector<HTMLTextAreaElement>("textarea.bot-inline-instructions"));
    const box = host.querySelector<HTMLElement>(".bot-inline-instructions");
    host
      .querySelector(".bot-instructions")
      ?.classList.toggle("is-long", Boolean(box && box.scrollHeight > box.clientHeight + 1));
  };
  md().setRedraw(draw);
  draw();
  if (editable) void loadContextModel(`persona:${persona.id}`, draw);
  else resetContextModel();
  if (canManageSlack) void loadPersonaSlack(persona.id, draw);
  else resetPersonaSlack();
}

async function deletePersona(persona: PersonaView): Promise<void> {
  if (!window.confirm(`Delete ${persona.name}? Conversations using it will continue without it.`)) return;
  await md().busy(
    persona,
    async () => {
      await api(`/api/personas/${encodeURIComponent(persona.id)}`, { method: "DELETE", body: "{}" });
      md().removeFromList(persona.id);
      md().setNotice("");
      md().backToList();
    },
    `Couldn't delete ${persona.name}.`,
  );
}
