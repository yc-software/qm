import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { AlertTriangle, Building2, Hash, KeyRound, Lock, Search, Users, X } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { api, ApiError } from "./core-bridge";
import { icon } from "./icons";
import { avatarTpl, menuSelect } from "./ui";
import { appState } from "./shell-state";
import {
  ROLE_HINTS,
  ROLE_LABELS,
  ROLE_ORDER,
  type OwnCredential,
  type PersonaAccessInput,
  type PersonaDetail,
  type PersonaRole,
} from "./bot-types";

export async function updatePersonaAccess<T extends PersonaAccessInput>(
  personaId: string,
  fetchPersona: (id: string) => Promise<{ access: T[] }>,
  transform: (access: T[]) => T[] | null,
  confirmPublicCredentialAccess = false,
): Promise<T[] | null> {
  const { access } = await fetchPersona(personaId);
  const next = transform(access);
  if (!next) return null;
  await api(`/api/personas/${encodeURIComponent(personaId)}/access`, {
    method: "PUT",
    body: JSON.stringify({
      access: next.map(({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) })),
      ...(confirmPublicCredentialAccess ? { confirmPublicCredentialAccess: true } : {}),
    }),
  });
  return next;
}

function personaGrantAvatar(scopeId: string, avatarName: string, avatarUrl?: string): TemplateResult {
  if (scopeId.startsWith("org:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Building2, 16)}</span>`;
  if (scopeId.startsWith("team:"))
    return html`<span class="project-member-avatar" aria-hidden="true">${icon(Users, 16)}</span>`;
  return avatarTpl({ key: scopeId, name: avatarName, avatarUrl });
}

export function personaAccessRowTpl(opts: {
  scopeId: string;
  label: string;
  avatarName?: string;
  avatarUrl?: string;
  avatar?: TemplateResult;
  role: PersonaRole;
  editable: boolean;
  disabled?: boolean;
  onSelect?: (value: string | null) => void;
}): TemplateResult {
  return html`<div class="permission-row project-member-row" data-scope=${opts.scopeId}>
    ${opts.avatar ?? personaGrantAvatar(opts.scopeId, opts.avatarName ?? opts.label, opts.avatarUrl)}
    <span class="permission-person-label" dir="auto">${opts.label}</span>
    ${
      opts.editable && opts.onSelect
        ? html`<fieldset class="permission-control" ?disabled=${Boolean(opts.disabled)}>
            ${menuSelect({
              value: opts.role,
              ariaLabel: `Access for ${opts.label}`,
              options: [
                ...ROLE_ORDER.map((role) => ({ value: role, label: ROLE_LABELS[role], description: ROLE_HINTS[role] })),
                { value: "none", label: "Remove access" },
              ],
              onSelect: opts.onSelect,
            })}
          </fieldset>`
        : html`<span class="permission-owner">${ROLE_LABELS[opts.role]}</span>`
    }
  </div>`;
}

export function credentialExposureMessage(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body as { error?: unknown; message?: unknown } | null;
  return body?.error === "confirm_credential_exposure" && typeof body.message === "string" ? body.message : null;
}

export function exposureConfirmTpl(
  message: string,
  busy: boolean,
  confirmLabel: string,
  onConfirm: () => void,
  onCancel: () => void,
): TemplateResult {
  return html`<div class="bot-exposure-confirm" role="alertdialog" aria-label="Confirm credential access">
    <div class="bot-exposure-confirm-body">
      <span class="bot-exposure-confirm-glyph" aria-hidden="true">${icon(AlertTriangle, 16)}</span>
      <p>${message}</p>
    </div>
    <div class="bot-exposure-confirm-actions">
      <button class="btn" type="button" ?disabled=${busy} @click=${onCancel}>Cancel</button>
      <button class="btn primary" type="button" ?disabled=${busy} @click=${onConfirm}>${confirmLabel}</button>
    </div>
  </div>`;
}

export async function openCredentialPicker(persona: PersonaDetail, reload: (flash: string) => void): Promise<void> {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog bot-pick";
  dialog.setAttribute("aria-labelledby", "bot-pick-heading");
  document.body.append(dialog);
  let credentials: OwnCredential[] | null = null;
  let query = "";
  let error = "";
  let busyNow = false;
  let pendingConfirm: { credential: OwnCredential; message: string } | null = null;
  const close = () => {
    dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!busyNow) close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !busyNow) close();
  });
  const attached = new Set(persona.credentials.filter((c) => c.ownerId === appState.me?.user).map((c) => c.service));
  const attach = async (credential: OwnCredential, confirmed = false) => {
    if (busyNow) return;
    busyNow = true;
    error = "";
    draw();
    try {
      await api(`/api/personas/${encodeURIComponent(persona.id)}/credentials`, {
        method: "POST",
        body: JSON.stringify({
          credentialId: credential.id,
          ...(confirmed ? { confirmPublicCredentialAccess: true } : {}),
        }),
      });
      close();
      reload(`Attached ${credential.service}.`);
    } catch (e) {
      const warning = credentialExposureMessage(e);
      if (warning) pendingConfirm = { credential, message: warning };
      else error = errMessage(e, "Couldn't attach that credential.");
      busyNow = false;
      if (dialog.isConnected) draw();
    }
  };
  const rows = (): TemplateResult | TemplateResult[] => {
    if (credentials === null) return html`<p class="bot-pick-empty" role="status">Loading…</p>`;
    const term = query.trim().toLowerCase();
    const shown = credentials.filter((c) => `${c.service} ${c.accountLabel ?? ""}`.toLowerCase().includes(term));
    if (!shown.length)
      return html`<p class="bot-pick-empty">
        ${credentials.length ? "No matches." : "You have no saved credentials yet."}
      </p>`;
    return shown.map((credential) => {
      const done = attached.has(credential.service);
      return html`<button
        class="bot-pick-row"
        type="button"
        ?disabled=${busyNow || done}
        @click=${() => void attach(credential)}
      >
        <span class="bot-pick-glyph">${icon(KeyRound, 15)}</span>
        <span class="bot-pick-text"
          ><span class="bot-pick-name" dir="auto">${credential.service}</span
          >${credential.accountLabel ? html`<span class="bot-pick-meta" dir="auto">${credential.accountLabel}</span>` : nothing}</span
        >
        <span class="bot-pick-cta">${done ? "Attached" : "Attach"}</span>
      </button>`;
    });
  };
  const draw = () =>
    render(
      html`<div class="bot-pick-head">
          <h2 id="bot-pick-heading">Attach a credential</h2>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        <label class="bot-pick-search">
          ${icon(Search, 15)}
          <input
            type="text"
            autocomplete="off"
            aria-label="Search credentials"
            placeholder="Search your credentials"
            .value=${live(query)}
            @input=${(e: Event) => {
              query = (e.currentTarget as HTMLInputElement).value;
              draw();
            }}
          />
        </label>
        ${
          pendingConfirm
            ? exposureConfirmTpl(
                pendingConfirm.message,
                busyNow,
                "Attach anyway",
                () => void attach(pendingConfirm!.credential, true),
                () => {
                  pendingConfirm = null;
                  draw();
                },
              )
            : nothing
        }
        <div class="bot-pick-list">${rows()}</div>
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}
        <p class="bot-pick-foot">${persona.name} uses it when it runs. You can detach it any time.</p>`,
      dialog,
    );
  draw();
  dialog.showModal();
  dialog.querySelector<HTMLInputElement>("input")?.focus();
  try {
    const overview = await api<{ credentials?: OwnCredential[] }>("/api/keychain/overview");
    credentials = (overview.credentials ?? []).slice().sort((a, b) => a.service.localeCompare(b.service));
  } catch (e) {
    credentials = [];
    error = errMessage(e, "Couldn't load your credentials.");
  }
  if (dialog.isConnected) draw();
}

export interface ChannelMatch {
  scopeId: string;
  channelId: string;
  name: string;
  isPrivate: boolean;
}

async function searchDirectoryChannels(query = ""): Promise<ChannelMatch[]> {
  const response = await api<{ channels?: ChannelMatch[] }>(
    `/api/directory/channels?q=${encodeURIComponent(query.trim())}`,
  );
  return response.channels ?? [];
}

export interface ChannelSearch {
  readonly query: string;
  readonly channels: ChannelMatch[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string;
  load(query?: string): Promise<void>;
  type(query: string): void;
  clearError(): void;
  clear(): void;
}

export function channelSearch(opts: {
  onUpdate: () => void;
  filter?: (channel: ChannelMatch) => boolean;
  alive?: () => boolean;
}): ChannelSearch {
  let query = "";
  let channels: ChannelMatch[] = [];
  let loading = false;
  let loaded = false;
  let error = "";
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isAlive = () => (opts.alive ? opts.alive() : true);
  const load = async (nextQuery = query) => {
    query = nextQuery;
    clearTimeout(timer);
    const request = ++sequence;
    loading = true;
    error = "";
    if (isAlive()) opts.onUpdate();
    try {
      const found = await searchDirectoryChannels(query);
      if (request !== sequence || !isAlive()) return;
      channels = opts.filter ? found.filter(opts.filter) : found;
      loaded = true;
    } catch (cause) {
      if (request !== sequence || !isAlive()) return;
      error = errMessage(cause, "Couldn't load channels.");
    } finally {
      if (request === sequence && isAlive()) {
        loading = false;
        opts.onUpdate();
      }
    }
  };
  return {
    get query() {
      return query;
    },
    get channels() {
      return channels;
    },
    get loading() {
      return loading;
    },
    get loaded() {
      return loaded;
    },
    get error() {
      return error;
    },
    load,
    type(next: string) {
      query = next;
      clearTimeout(timer);
      sequence++;
      timer = setTimeout(() => void load(query), 180);
    },
    clearError() {
      error = "";
    },
    clear() {
      clearTimeout(timer);
      sequence++;
    },
  };
}

export async function openChannelPicker(
  persona: PersonaDetail,
  deps: {
    fetchPersona: (id: string) => Promise<PersonaDetail>;
    onAdded: (personaId: string, flash: string) => Promise<void>;
  },
): Promise<void> {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog bot-pick";
  dialog.setAttribute("aria-labelledby", "bot-pick-heading");
  document.body.append(dialog);
  let saving = false;
  let addError = "";
  let pendingConfirm: { channel: ChannelMatch; message: string } | null = null;
  const granted = new Set(persona.access.map((grant) => grant.scopeId));
  const search = channelSearch({
    onUpdate: () => draw(),
    filter: (channel) => !granted.has(channel.scopeId),
    alive: () => dialog.isConnected,
  });
  const close = () => {
    search.clear();
    dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!saving) close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !saving) close();
  });
  const add = async (channel: ChannelMatch, confirmed = false) => {
    if (saving) return;
    saving = true;
    addError = "";
    draw();
    try {
      await updatePersonaAccess(
        persona.id,
        deps.fetchPersona,
        (current) =>
          current.some((grant) => grant.scopeId === channel.scopeId)
            ? null
            : [...current, { scopeId: channel.scopeId, role: "read" as const, pinned: false, personasEnabled: true }],
        confirmed,
      );
      close();
      await deps.onAdded(persona.id, `Added #${channel.name}.`);
    } catch (cause) {
      const warning = credentialExposureMessage(cause);
      if (warning) pendingConfirm = { channel, message: warning };
      else addError = errMessage(cause, "Couldn't add that channel.");
      saving = false;
      if (dialog.isConnected) draw();
    }
  };
  const draw = () => {
    const error = addError || search.error;
    render(
      html`<div class="bot-pick-head">
          <h2 id="bot-pick-heading">Add to a Slack channel</h2>
          <button class="chip-x" type="button" aria-label="Close" ?disabled=${saving} @click=${close}>
            ${icon(X, 16)}
          </button>
        </div>
        <label class="bot-pick-search">
          ${icon(Search, 15)}
          <input
            type="text"
            autocomplete="off"
            aria-label="Search channels"
            placeholder="Search channels you're in"
            .value=${live(search.query)}
            ?disabled=${saving}
            @input=${(event: Event) => search.type((event.currentTarget as HTMLInputElement).value)}
          />
        </label>
        ${
          pendingConfirm
            ? exposureConfirmTpl(
                pendingConfirm.message,
                saving,
                "Add channel",
                () => void add(pendingConfirm!.channel, true),
                () => {
                  pendingConfirm = null;
                  draw();
                },
              )
            : nothing
        }
        <div class="bot-pick-list" aria-busy=${search.loading ? "true" : "false"}>
          ${search.channels.map(
            (channel) =>
              html`<button class="bot-pick-row" type="button" ?disabled=${saving} @click=${() => void add(channel)}>
                <span class="bot-pick-glyph">${icon(channel.isPrivate ? Lock : Hash, 15)}</span>
                <span class="bot-pick-text"><span class="bot-pick-name" dir="auto">${channel.name}</span></span>
                <span class="bot-pick-cta">Add</span>
              </button>`,
          )}
          ${!search.channels.length && !error ? html`<p class="bot-pick-empty" role="status">${search.loading ? "Searching…" : "No matching channels."}</p>` : nothing}
        </div>
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}
        <p class="bot-pick-foot">People there can use ${persona.name} in threads.</p>`,
      dialog,
    );
  };
  draw();
  dialog.showModal();
  dialog.querySelector<HTMLInputElement>("input")?.focus();
  void search.load();
}
