import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Bot, Hash, KeyRound, Lock, Search, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { api, type ProjectIcon } from "./core-bridge";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { openProjectIconPicker, projectIconTpl } from "./project-icon";
import { stopWatchingBots } from "./bot-watch";
import { resetContextModel } from "./context-model";
import { resetPersonaSlack } from "./persona-slack";
import { appState } from "./shell-state";
import type { OwnCredential, PersonaDetail, PersonaView } from "./bot-types";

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

function newBotFormTpl(
  state: NewBotState,
  redraw: () => void,
  onCreated: (created: PersonaView) => void,
): TemplateResult {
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
      const saved = await api<{ persona: PersonaView; slackIconWarning?: string }>("/api/personas", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onCreated(saved.persona);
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
          ${projectIconTpl(state.icon ?? NEW_BOT_ICON, 22) ?? icon(Bot, 22)}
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

export function showNewPersonaForm(
  host: HTMLElement | null,
  deps: { onBack: () => void; onCreated: (created: PersonaView) => void },
): void {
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
        ${listBackLink("Bots", deps.onBack)}
        <h1 class="pane-title">New bot</h1>
        <div class="bot-manage-grid">
          <div class="bot-manage-col">${newBotFormTpl(state, draw, deps.onCreated)}</div>
        </div>
      </div>`,
      host,
    );
  };
  draw();
  host.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')?.focus();
}
