import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Hash, KeyRound, Lock, Search, X } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { api } from "./core-bridge";
import { icon } from "./icons";
import { appState } from "./shell-state";
import type { OwnCredential, PersonaDetail } from "./bot-types";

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

interface ChannelMatch {
  scopeId: string;
  channelId: string;
  name: string;
  isPrivate: boolean;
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
  let query = "";
  let channels: ChannelMatch[] = [];
  let searching = false;
  let saving = false;
  let error = "";
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const granted = new Set(persona.access.map((grant) => grant.scopeId));
  const close = () => {
    clearTimeout(timer);
    sequence++;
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
  const search = async () => {
    const request = ++sequence;
    searching = true;
    error = "";
    draw();
    try {
      const response = await api<{ channels?: ChannelMatch[] }>(
        `/api/directory/channels?q=${encodeURIComponent(query.trim())}`,
      );
      if (request !== sequence || !dialog.isConnected) return;
      channels = (response.channels ?? []).filter((channel) => !granted.has(channel.scopeId));
    } catch (cause) {
      if (request !== sequence || !dialog.isConnected) return;
      error = errMessage(cause, "Couldn't load channels.");
    } finally {
      if (request === sequence && dialog.isConnected) {
        searching = false;
        draw();
      }
    }
  };
  const add = async (channel: ChannelMatch) => {
    if (saving) return;
    saving = true;
    error = "";
    draw();
    try {
      const current = await deps.fetchPersona(persona.id);
      if (!current.access.some((grant) => grant.scopeId === channel.scopeId)) {
        await api(`/api/personas/${encodeURIComponent(persona.id)}/access`, {
          method: "PUT",
          body: JSON.stringify({
            access: [...current.access, { scopeId: channel.scopeId, role: "read" as const, pinned: false }].map(
              ({ scopeId, role, pinned }) => ({ scopeId, role, ...(pinned ? { pinned } : {}) }),
            ),
          }),
        });
      }
      close();
      await deps.onAdded(persona.id, `Added #${channel.name}.`);
    } catch (cause) {
      error = errMessage(cause, "Couldn't add that channel.");
      saving = false;
      if (dialog.isConnected) draw();
    }
  };
  const draw = () =>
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
            .value=${live(query)}
            ?disabled=${saving}
            @input=${(event: Event) => {
              query = (event.currentTarget as HTMLInputElement).value;
              clearTimeout(timer);
              sequence++;
              timer = setTimeout(() => void search(), 180);
            }}
          />
        </label>
        <div class="bot-pick-list" aria-busy=${searching ? "true" : "false"}>
          ${channels.map(
            (channel) =>
              html`<button class="bot-pick-row" type="button" ?disabled=${saving} @click=${() => void add(channel)}>
                <span class="bot-pick-glyph">${icon(channel.isPrivate ? Lock : Hash, 15)}</span>
                <span class="bot-pick-text"><span class="bot-pick-name" dir="auto">${channel.name}</span></span>
                <span class="bot-pick-cta">Add</span>
              </button>`,
          )}
          ${!channels.length && !error ? html`<p class="bot-pick-empty" role="status">${searching ? "Searching…" : "No matching channels."}</p>` : nothing}
        </div>
        ${error ? html`<p class="composer-error" role="alert">${error}</p>` : nothing}
        <p class="bot-pick-foot">People there can use ${persona.name} in threads.</p>`,
      dialog,
    );
  draw();
  dialog.showModal();
  dialog.querySelector<HTMLInputElement>("input")?.focus();
  void search();
}
