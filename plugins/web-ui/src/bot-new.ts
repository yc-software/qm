import { html, nothing, render, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { live } from "lit/directives/live.js";
import { errMessage, swallow } from "../../chassis/src/errors";
import { Check, Plus } from "lucide";
import { api, type ProjectIcon } from "./core-bridge";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { openProjectIconPicker, redrawProjectIconPicker } from "./project-icon";
import { botAvatarTpl, botColorSwatchesTpl, withIconBg, type BotState } from "./bot-presence";
import { stopWatchingBots } from "./bot-watch";
import { resetContextModel } from "./context-model";
import { resetPersonaSlack } from "./persona-slack";
import { tip } from "./tooltip";
import { sheenLabel } from "./ui";
import { modKeyLabel } from "./viewport";
import type { PersonaView } from "./bot-types";

interface SuggestedJob {
  title: string;
  schedule: string;
}

interface BotSuggestion {
  name: string;
  description: string;
  icon: ProjectIcon;
}

type SuggestedField = "name" | "description" | "icon";

interface JobChoice extends SuggestedJob {
  picked: boolean;
}

type NewBotCreated = (created: PersonaView, kickoff?: string) => void;

interface NewBotState {
  brief: string;
  name: string;
  description: string;
  icon: ProjectIcon | null;
  bg: string | null;
  jobs: JobChoice[];
  touched: Record<SuggestedField, boolean>;
  suggesting: boolean;
  suggestFailed: boolean;
  suggestedFor: string;
  jobsLoading: boolean;
  jobsFailed: boolean;
  jobsFor: string;
  jobsSeq: number;
  arrived: SuggestedField[];
  seq: number;
  timer: ReturnType<typeof setTimeout> | null;
  error: string;
  saving: boolean;
}

const DRAFT_BOT_ID = "new-bot";
const SUGGEST_MIN_CHARS = 12;
const SUGGEST_DELAY_MS = 700;
const SHOWN_JOBS = 3;

const awaitsSuggestion = (state: NewBotState): boolean =>
  !state.touched.name || !state.touched.description || !state.touched.icon;

async function suggestIdentity(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.suggestedFor || !awaitsSuggestion(state)) return;
  const seq = ++state.seq;
  state.suggesting = true;
  state.suggestFailed = false;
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
    if (seq === state.seq) state.suggestFailed = true;
  } finally {
    if (seq === state.seq) {
      state.suggesting = false;
      redraw();
    }
  }
}

async function suggestJobs(state: NewBotState, redraw: () => void): Promise<void> {
  const brief = state.brief.trim();
  if (brief.length < SUGGEST_MIN_CHARS || brief === state.jobsFor) return;
  const seq = ++state.jobsSeq;
  state.jobsLoading = true;
  state.jobsFailed = false;
  redraw();
  try {
    const got = await api<{ jobs: SuggestedJob[] }>("/api/personas/suggest-jobs", {
      method: "POST",
      body: JSON.stringify({ brief }),
    });
    if (seq !== state.jobsSeq) return;
    state.jobs = mergeJobs(state.jobs, got.jobs);
    state.jobsFor = brief;
  } catch (err) {
    swallow("bot job suggestion", err);
    if (seq === state.jobsSeq) state.jobsFailed = true;
  } finally {
    if (seq === state.jobsSeq) {
      state.jobsLoading = false;
      redraw();
    }
  }
}

function suggestFromBrief(state: NewBotState, redraw: () => void): void {
  void suggestIdentity(state, redraw);
  void suggestJobs(state, redraw);
}

function mergeJobs(current: readonly JobChoice[], suggested: readonly SuggestedJob[]): JobChoice[] {
  const picked = current.filter((job) => job.picked);
  const fresh = suggested
    .filter((job) => !picked.some((p) => p.title === job.title))
    .map((job) => ({ ...job, picked: false }));
  return [...picked, ...fresh].slice(0, Math.max(SHOWN_JOBS, picked.length));
}

function jobsKickoff(jobs: readonly SuggestedJob[]): string | undefined {
  if (!jobs.length) return undefined;
  return ["Set up these recurring jobs for yourself:", ...jobs.map((job) => `- ${job.title} (${job.schedule})`)].join(
    "\n",
  );
}

function jobsStatusTpl(state: NewBotState, redraw: () => void): TemplateResult | typeof nothing {
  if (state.jobsLoading) return sheenLabel("Thinking up jobs…", true);
  if (!state.jobsFailed) return nothing;
  return html`<span class="bot-new-failed">Couldn't suggest jobs.</span>
    <button
      type="button"
      class="bot-new-retry"
      @click=${() => {
        state.jobsFor = "";
        void suggestJobs(state, redraw);
      }}
    >
      Retry
    </button>`;
}

function jobsTpl(state: NewBotState, redraw: () => void): TemplateResult | typeof nothing {
  if (!state.jobs.length && !state.jobsLoading && !state.jobsFailed) return nothing;
  return html`<div
    class="bot-new-jobs"
    role="group"
    aria-labelledby="bot-new-jobs-label"
    aria-busy=${state.jobsLoading ? "true" : "false"}
  >
    <div class="bot-new-jobs-head">
      <span class="bot-new-jobs-label" id="bot-new-jobs-label">Jobs it could take on</span>
      <span class="bot-new-jobs-status" aria-live="polite">${jobsStatusTpl(state, redraw)}</span>
    </div>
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
          <span class="bot-new-jobpick-title" dir="auto">${job.title}</span>
          <span class="bot-new-jobpick-when" dir="auto">${job.schedule}</span>
        </button>`,
    )}
  </div>`;
}

function jobbarNote(state: NewBotState): string {
  const picked = state.jobs.filter((job) => job.picked).length;
  if (!picked) return "This becomes its instructions. You can edit it later.";
  return `It sets up ${picked === 1 ? "this job" : `these ${picked} jobs`} in its first chat.`;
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
  if (state.suggestFailed) return html`<span class="bot-new-failed">Couldn't suggest a name. Type one above.</span>`;
  if (state.suggestedFor) return "Suggested from the job. Edit anything above.";
  return "A name, icon and one-liner are suggested as you type.";
}

function newBotFormTpl(state: NewBotState, redraw: () => void, onCreated: NewBotCreated): TemplateResult {
  const queueSuggest = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => suggestFromBrief(state, redraw), SUGGEST_DELAY_MS);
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
      await suggestIdentity(state, redraw);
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
    const look = state.icon || state.bg ? withIconBg(state.icon, state.bg) : null;
    if (look) body.icon = look;
    state.saving = true;
    state.error = "";
    redraw();
    try {
      const saved = await api<{ persona: PersonaView; slackIconWarning?: string }>("/api/personas", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onCreated(saved.persona, jobsKickoff(state.jobs.filter((job) => job.picked)));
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
      current: state.icon ?? undefined,
      header: () =>
        botColorSwatchesTpl(state.bg, (bg) => {
          state.bg = bg;
          redraw();
          redrawProjectIconPicker();
        }),
      onPick: async (value) => {
        state.icon = value;
        state.touched.icon = true;
        redraw();
        return null;
      },
    });
  const bot = { id: DRAFT_BOT_ID, icon: state.icon, bg: state.bg };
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
          ${keyed(JSON.stringify([state.icon, state.bg]), botAvatarTpl(bot, 60, avatarState(state)))}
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
              suggestFromBrief(state, redraw);
            }}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitFrom(e);
            }}
          ></textarea>
          ${jobsTpl(state, redraw)}
          <div class="bot-new-jobbar">
            <div class="bot-new-jobnote">
              <span class="form-error" role="alert">${state.error}</span>
              ${state.error ? nothing : html`<span>${jobbarNote(state)}</span>`}
            </div>
            <button class="btn primary" type="submit" ?disabled=${state.saving || !state.brief.trim()}>
              ${state.saving ? "Creating…" : html`Create bot<kbd aria-hidden="true">${modKeyLabel()}↵</kbd>`}
            </button>
          </div>
        </div>
      </section>
    </form>
  `;
}

export function showNewPersonaForm(
  host: HTMLElement | null,
  deps: { onBack: () => void; onCreated: NewBotCreated },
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
    bg: null,
    jobs: [],
    touched: { name: false, description: false, icon: false },
    suggesting: false,
    suggestFailed: false,
    suggestedFor: "",
    jobsLoading: false,
    jobsFailed: false,
    jobsFor: "",
    jobsSeq: 0,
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
