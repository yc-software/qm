import { html, nothing, render, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { live } from "lit/directives/live.js";
import { errMessage, swallow } from "../../chassis/src/errors";
import { api, type ProjectIcon } from "./core-bridge";
import { listBackLink } from "./list-page";
import { openProjectIconPicker } from "./project-icon";
import { botAvatarTpl, type BotState } from "./bot-presence";
import { stopWatchingBots } from "./bot-watch";
import { resetContextModel } from "./context-model";
import { resetPersonaSlack } from "./persona-slack";
import { tip } from "./tooltip";
import { sheenLabel } from "./ui";
import { modKeyLabel } from "./viewport";
import type { PersonaView } from "./bot-types";

interface BotSuggestion {
  name: string;
  description: string;
  icon: ProjectIcon;
}

type SuggestedField = keyof BotSuggestion;

interface NewBotState {
  brief: string;
  name: string;
  description: string;
  icon: ProjectIcon | null;
  touched: Record<SuggestedField, boolean>;
  suggesting: boolean;
  suggestedFor: string;
  arrived: SuggestedField[];
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
  error: string;
  saving: boolean;
}

const DRAFT_BOT_ID = "new-bot";
const NEW_BOT_ICON: ProjectIcon = { kind: "emoji", value: "🤖" };
const SUGGEST_MIN_CHARS = 12;
const SUGGEST_DELAY_MS = 700;

const awaitsSuggestion = (state: NewBotState): boolean =>
  !state.touched.name || !state.touched.description || !state.touched.icon;

async function suggestBot(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.suggestedFor || !awaitsSuggestion(state)) return;
  const seq = ++state.seq;
  state.suggesting = true;
  redraw();
  try {
    const got = await api<BotSuggestion>("/api/personas/suggest", {
      method: "POST",
      body: JSON.stringify({ brief }),
    });
    if (seq !== state.seq) return;
    if (!state.touched.name && got.name !== state.name) {
      state.name = got.name;
      state.arrived.push("name");
    }
    if (!state.touched.description && got.description !== state.description) {
      state.description = got.description;
      state.arrived.push("description");
    }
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

function fitTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
  el.style.overflowY = el.scrollHeight > el.clientHeight + 1 ? "auto" : "hidden";
}

function arrive(el: HTMLElement | null): void {
  if (!el?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  el.animate(
    [
      { opacity: 0, transform: "translateY(4px)" },
      { opacity: 1, transform: "none" },
    ],
    { duration: 280, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
  );
}

function avatarState(state: NewBotState): BotState | null {
  if (state.icon) return null;
  return state.suggesting ? "working" : "resting";
}

function suggestionNote(state: NewBotState): TemplateResult | string {
  if (!awaitsSuggestion(state)) return "";
  if (state.suggesting) return sheenLabel("Reading the job…", true);
  if (state.suggestedFor) return "Suggested a name, icon and one-liner. Edit them above.";
  return "A name, icon and one-liner are suggested as you type.";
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
    const form = e.currentTarget as HTMLFormElement;
    if (!state.brief.trim()) {
      form.querySelector<HTMLElement>('[name="instructions"]')?.focus();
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
      form.querySelector<HTMLElement>('[name="name"]')?.focus();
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
  const submitFrom = (e: KeyboardEvent): void => {
    e.preventDefault();
    (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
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
  const bot = { id: DRAFT_BOT_ID, icon: state.icon };
  return html`
    <form class="bot-new-form" @submit=${submit}>
      <header class="bot-head">
        <button
          class="bot-new-avatar"
          type="button"
          aria-label="Choose an icon"
          ?data-has-icon=${!!state.icon}
          ${tip("Choose an icon")}
          @click=${pickIcon}
        >
          ${keyed(JSON.stringify(state.icon), botAvatarTpl(bot, 60, avatarState(state)))}
        </button>
        <div class="bot-head-text">
          <input
            class="bot-new-name bot-inline-field"
            name="name"
            autocomplete="off"
            placeholder="New bot"
            aria-label="Bot name"
            dir="auto"
            .value=${live(state.name)}
            @input=${(e: Event) => {
              state.name = (e.currentTarget as HTMLInputElement).value;
              state.touched.name = true;
            }}
          />
          <textarea
            class="bot-new-description bot-inline-field"
            name="description"
            rows="1"
            autocomplete="off"
            placeholder="What it's for, in a line"
            aria-label="Description"
            dir="auto"
            .value=${live(state.description)}
            @input=${(e: Event) => {
              const el = e.currentTarget as HTMLTextAreaElement;
              if (el.value.includes("\n")) el.value = el.value.replaceAll("\n", " ");
              state.description = el.value;
              state.touched.description = true;
              fitTextarea(el);
            }}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter" && !e.isComposing) submitFrom(e);
            }}
          ></textarea>
        </div>
      </header>
      <section class="bot-new-job">
        <div class="bot-new-job-head">
          <label for="bot-new-job">Give it a job</label>
          <span class="bot-new-note" aria-live="polite">${suggestionNote(state)}</span>
        </div>
        <div class="bot-new-jobbox">
          <textarea
            id="bot-new-job"
            name="instructions"
            rows="5"
            placeholder="Every morning, check last night's CI runs and tell me which failures are new."
            .value=${live(state.brief)}
            @input=${(e: Event) => {
              const el = e.currentTarget as HTMLTextAreaElement;
              const wasBlank = !state.brief.trim();
              state.brief = el.value;
              fitTextarea(el);
              queueSuggest();
              if (wasBlank !== !state.brief.trim()) redraw();
            }}
            @blur=${() => {
              if (state.timer) clearTimeout(state.timer);
              void suggestBot(state, redraw);
            }}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitFrom(e);
            }}
          ></textarea>
          <div class="bot-new-jobbar">
            <div class="bot-new-jobnote">
              <span class="form-error" role="alert">${state.error}</span>
              ${state.error ? nothing : html`<span>This becomes its instructions. You can edit it later.</span>`}
            </div>
            <button class="btn primary" type="submit" ?disabled=${state.saving || !state.brief.trim()}>
              ${state.saving ? "Creating…" : html`Create bot<kbd>${modKeyLabel()}↵</kbd>`}
            </button>
          </div>
        </div>
      </section>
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
    arrived: [],
    seq: 0,
    timer: null,
    error: "",
    saving: false,
  };
  const draw = () => {
    if (!host.isConnected) return;
    render(
      html`<div class="bot-page persona-detail bot-new">
        ${listBackLink("Bots", deps.onBack)} ${newBotFormTpl(state, draw, deps.onCreated)}
      </div>`,
      host,
    );
    fitTextarea(host.querySelector<HTMLTextAreaElement>(".bot-new-description"));
    fitTextarea(host.querySelector<HTMLTextAreaElement>(".bot-new-jobbox textarea"));
    for (const field of state.arrived.splice(0)) arrive(host.querySelector<HTMLElement>(`.bot-head [name="${field}"]`));
  };
  draw();
  host.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')?.focus();
}
