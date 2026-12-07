import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Building2, KeyRound, Pin, Plus, Trash2, Users, X } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { api, isSharedScopeId, type ProjectIcon } from "./core-bridge";
import { listBackLink } from "./list-page";
import { openProjectIconPicker } from "./project-icon";
import { icon } from "./icons";
import { avatarTpl, menuSelect } from "./ui";
import { contextModelSection, loadContextModel, resetContextModel } from "./context-model";
import { loadPersonaSlack, personaSlackSection, resetPersonaSlack } from "./persona-slack";
import { sendToNewChat } from "./bot-chat";
import { BOT_BG_COLORS, botAvatarTpl, botTintStyle } from "./bot-presence";
import { stopWatchingBots } from "./bot-watch";
import { credentialExposureMessage, openChannelPicker, openCredentialPicker } from "./bot-pickers";
import { scopeGlyph, scopeTitle } from "./contexts";
import { cronScheduleSummary } from "./cron-format";
import { appState, can, orgName } from "./shell-state";
import {
  canEditPersona,
  canSharePersona,
  cronTitle,
  ROLE_LABELS,
  ROLE_ORDER,
  type Flash,
  type ManageField,
  type PersonaDetail,
  type PersonaGrant,
  type PersonaRole,
  type PersonaView,
} from "./bot-types";

function rowAction(label: string, glyph: Parameters<typeof icon>[0], run: () => void): TemplateResult {
  return html`<button type="button" class="persona-link-btn" @click=${run}>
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
  ownerScope: (persona: PersonaView) => string;
  iconNotice: (done: string, persona: PersonaView, warning?: string) => Flash;
  setNotice: (msg: string) => void;
  personaIconTpl: (value: ProjectIcon | null | undefined, size?: number) => TemplateResult;
  busyId: () => string | null;
  setBusyId: (id: string | null) => void;
  busy: (persona: PersonaView, work: () => Promise<void>, fallback: string) => Promise<void>;
  personaActions: (persona: PersonaView) => TemplateResult;
  redraw: () => void;
}

let depsRef: ManageDeps | null = null;
const md = (): ManageDeps => depsRef!;

export function focusManageField(field: ManageField): void {
  const selector = field === "description" ? ".bot-inline-desc" : ".bot-inline-prompt";
  const el = document.querySelector<HTMLTextAreaElement>(selector);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.focus();
}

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

function grantAvatar(scopeId: string, avatarName: string): TemplateResult {
  if (scopeId.startsWith("org:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`;
  if (scopeId.startsWith("team:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Users, 16)}</span>`;
  return avatarTpl({ key: scopeId, name: avatarName });
}

function accessRowTpl(persona: PersonaDetail, grant: PersonaGrant, lastOwner: boolean): TemplateResult {
  const label = grantLabel(grant);
  const avatarName = isMe(grant) ? appState.me?.displayName || appState.me?.user || label : label;
  const editable = canSharePersona(persona.role) && !lastOwner;
  return html`<div class="permission-row project-member-row" data-scope=${grant.scopeId}>
    ${grantAvatar(grant.scopeId, avatarName)}
    <span class="permission-person-label" dir="auto">${label}</span>
    ${
      editable
        ? html`<fieldset class="permission-control" ?disabled=${md().busyId() !== null}>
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
  return sectionTpl("Skills", actions, body);
}

function cronsSection(persona: PersonaDetail): TemplateResult {
  const body = persona.crons?.length
    ? html`<div class="persona-skill-list">
        ${persona.crons.map(
          (cron) =>
            html`<button class="persona-skill" type="button" @click=${() => md().openCron(cron.id)}>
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
    "Channels and groups",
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
  return sectionTpl(
    "Who has access",
    owner ? rowAction("Add people", Plus, () => void md().sharePersona(persona)) : nothing,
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
  if (md().busyId()) return false;
  md().setBusyId(persona.id);
  md().setActionError("");
  md().redraw();
  try {
    const { access } = await md().fetchPersona(persona.id);
    const payload = change(access).map(({ scopeId, role, pinned }) => ({
      scopeId,
      role,
      ...(pinned ? { pinned } : {}),
    }));
    try {
      await api(`/api/personas/${encodeURIComponent(persona.id)}/access`, {
        method: "PUT",
        body: JSON.stringify({ access: payload }),
      });
    } catch (firstErr) {
      const warning = credentialExposureMessage(firstErr);
      if (!warning) throw firstErr;
      if (!window.confirm(warning)) {
        md().setBusyId(null);
        md().redraw();
        return false;
      }
      await api(`/api/personas/${encodeURIComponent(persona.id)}/access`, {
        method: "PUT",
        body: JSON.stringify({ access: payload, confirmPublicCredentialAccess: true }),
      });
    }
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

export function showPersonaManage(deps: ManageDeps, persona: PersonaDetail, flash: Flash, push = false): void {
  depsRef = deps;
  const host = md().host(persona.id);
  if (!host) return;
  md().syncUrl(persona.id, push);
  md().setActionError("");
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
  const reload = (message: Flash): void => void md().openPersona(persona.id, message);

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
      md().updateList(saved.persona);
      if (saved.slackIconWarning) flash = md().iconNotice("Saved.", saved.persona, saved.slackIconWarning);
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
          ${listBackLink(persona.name, () => void md().openPersona(persona.id, "", { push: true, manage: false }))}
          <div class="bot-manage-topbar-right">
            ${statusLabel ? html`<span class="bot-save-pill" role="status">${statusLabel}</span>` : nothing}
            <div class="persona-detail-actions">${md().personaActions(persona)}</div>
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
        ${md().actionError() ? html`<div class="form-error persona-action-error" role="alert">${md().actionError()}</div>` : nothing}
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
            ${canManageSlack ? personaSlackSection(persona.id, draw, (done, warning) => md().iconNotice(done, persona, warning)) : nothing}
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
