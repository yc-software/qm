import { html, nothing, render, type TemplateResult } from "lit";
import { Bot, Check, Plus } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { api, type ProjectIcon } from "./core-bridge";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { openProjectIconPicker, projectIconTpl } from "./project-icon";
import { stopWatchingBots } from "./bot-watch";
import { resetContextModel } from "./context-model";
import { resetPersonaSlack } from "./persona-slack";
import type { PersonaView } from "./bot-types";

type NewBotCreated = (created: PersonaView, kickoff?: string) => void;

interface BotSuggestion {
  name: string;
  description: string;
  icon: ProjectIcon;
}

interface NewBotPrefill {
  name: string;
  emoji: string;
  description: string;
  brief: string;
  jobs: string[];
}

interface NewBotState {
  brief: string;
  name: string;
  description: string;
  icon: ProjectIcon | null;
  jobs: Array<{ title: string; picked: boolean }>;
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

export function newBotQuery(prefill: NewBotPrefill): string {
  const params = new URLSearchParams({
    name: prefill.name,
    emoji: prefill.emoji,
    description: prefill.description,
    brief: prefill.brief,
  });
  for (const job of prefill.jobs) params.append("job", job);
  return `?${params}`;
}

function newBotPrefill(search: string): NewBotPrefill | null {
  const params = new URLSearchParams(search);
  const brief = params.get("brief")?.trim();
  if (!brief) return null;
  return {
    name: params.get("name")?.trim() ?? "",
    emoji: params.get("emoji")?.trim() ?? "",
    description: params.get("description")?.trim() ?? "",
    brief,
    jobs: params.getAll("job").flatMap((job) => (job.trim() ? [job.trim()] : [])),
  };
}

function jobsKickoff(jobs: readonly string[]): string | undefined {
  if (!jobs.length) return undefined;
  return ["Set up these recurring jobs for yourself:", ...jobs.map((job) => `- ${job}`)].join("\n");
}

function jobsTpl(state: NewBotState, redraw: () => void): TemplateResult | typeof nothing {
  if (!state.jobs.length) return nothing;
  const picked = state.jobs.filter((job) => job.picked).length;
  return html`<div class="bot-new-jobs" role="group" aria-labelledby="bot-new-jobs-label">
    <span class="bot-new-jobs-label" id="bot-new-jobs-label">Jobs it could take on</span>
    ${state.jobs.map(
      (job) =>
        html`<button
          type="button"
          class="bot-new-jobpick"
          aria-pressed=${job.picked ? "true" : "false"}
          @click=${() => {
            job.picked = !job.picked;
            redraw();
          }}
        >
          <span class="bot-new-jobpick-mark" aria-hidden="true">${icon(job.picked ? Check : Plus, 13)}</span>
          <span dir="auto">${job.title}</span>
        </button>`,
    )}
    <span class="hint" aria-live="polite"
      >${
        picked
          ? `It sets up ${picked === 1 ? "this job" : `these ${picked} jobs`} in its first chat.`
          : "This becomes its instructions. You can edit it later."
      }</span
    >
  </div>`;
}

async function suggestBot(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.suggestedFor) return;
  if (state.touched.name && state.touched.description && state.touched.icon) return;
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

function newBotFormTpl(state: NewBotState, redraw: () => void, onCreated: NewBotCreated): TemplateResult {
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
      onCreated(saved.persona, jobsKickoff(state.jobs.flatMap((job) => (job.picked ? [job.title] : []))));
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
      ${jobsTpl(state, redraw)}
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
  deps: { onBack: () => void; onCreated: NewBotCreated },
  search = "",
): void {
  if (!host) return;
  stopWatchingBots();
  resetContextModel();
  resetPersonaSlack();
  const prefill = newBotPrefill(search);
  const state: NewBotState = {
    brief: prefill?.brief ?? "",
    name: prefill?.name ?? "",
    description: prefill?.description ?? "",
    icon: prefill?.emoji ? { kind: "emoji", value: prefill.emoji } : null,
    jobs: (prefill?.jobs ?? []).map((title) => ({ title, picked: true })),
    touched: {
      name: Boolean(prefill?.name),
      description: Boolean(prefill?.description),
      icon: Boolean(prefill?.emoji),
    },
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
