import { html, nothing } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { settingsSection } from "../settings-layout.ts";
import { createModelPicker, type ModelCatalog } from "../model-picker.ts";
import { runtimeModelOptions, type EffortLevel, type ModelOption } from "../model-options.ts";
import { fieldSelect } from "../ui.ts";
import { loadoutActions, type LoadoutEntry } from "../composer-loadout.ts";
import { BUDGET, COMPACTION, RECALL, states, type SettingsState } from "./settings.ts";

const runtimeRows: [key: string, label: string, note: string, inherit?: string][] = [
  ["runtime", "Conversations", "The default model for conversations."],
  [
    "cron-runtime",
    "Frequent crons",
    "Crons that run more than once a day. Unset, each uses its job's scope default.",
    "Job's scope default",
  ],
  ["subagent-runtime", "Subagents", "Unset, each subagent uses its child scope's default.", "Child's scope default"],
  [
    "fallback-runtime",
    "Fallback",
    "A turn retries on this model when its provider fails. Unset, there is no fallback.",
    "No fallback",
  ],
];
const COMPACTION_LABEL = "Compaction keeps";
const BUDGET_LABEL = "History budget";
const RECALL_LABEL = "Recall";
type Embedding = { id: string; name: string; provider: string };
const pickers = new Map<string, ReturnType<typeof picker>>();
const modelOptions = new WeakMap<object, ModelOption[]>();

export function optionsFor(context: Record<string, any>): ModelOption[] {
  let options = modelOptions.get(context);
  if (!options) {
    const ids = ((context.baseModelOptions ?? []) as { id: string }[]).map((model) => model.id);
    options = runtimeModelOptions(ids, context.modelCatalog ?? {});
    modelOptions.set(context, options);
  }
  return options;
}

const value = (s: SettingsState) => s.draft.modelId;
const current = (s: SettingsState): LoadoutEntry => ({
  value: value(s),
  effort: s.draft.effortLevel as EffortLevel,
  fast: s.draft.fastMode === true,
});

function picker(s: SettingsState, inheritLabel?: string) {
  const state = { openMenu: null as string | null, menuQuery: "", effortLevel: "auto" as EffortLevel };
  const catalog: ModelCatalog = {
    options: () => optionsFor(s.context),
    supportsFast: (modelId) => (s.context.fastModeModelIds ?? []).includes(modelId),
    overridden: () => !s.draft.inherit,
  };
  const actions = loadoutActions(
    catalog.options,
    () => current(s),
    (option, entry) => {
      Object.assign(s.draft, {
        ...(s.key === "runtime" ? {} : { inherit: false }),
        modelId: option.model.id,
        effortLevel: entry.effort,
        fastMode: entry.fast,
      });
      s.changed();
    },
    catalog.supportsFast,
  );
  const control = createModelPicker<void>({
    host: () => document.querySelector<HTMLElement>(`[data-runtime-row="${s.key}"]`),
    redraw: () => s.render(),
    scopeKey: () => null,
    state,
    catalog,
    activeEntry: () => current(s),
    ...actions,
    effectiveFastMode: () => s.draft.fastMode === true,
    changeDefault: async () => {
      state.openMenu = null;
      s.change("inherit", true);
    },
    showDefaultAction: false,
    showInheritAction: !!inheritLabel,
    inheritLabel,
    get emptyLabel() {
      return s.draft.inherit ? inheritLabel : `${s.draft.modelId} (unavailable)`;
    },
  });
  return { control, state };
}

const row = (key: string, label: string, note: unknown, control: unknown) =>
  html`<div class="settings-row" data-runtime-row=${key}>
    <div class="settings-row-copy">
      <div class="settings-row-title">${label}</div>
      <div class="settings-row-note">${note}</div>
    </div>
    ${control}
  </div>`;

function runtimeRow(key: string, label: string, note: string, inheritLabel?: string) {
  const s = states.get(key)!;
  if (!s.available) return nothing;
  const { control, state } = pickers.get(key) ?? pickers.set(key, picker(s, inheritLabel)).get(key)!;
  state.effortLevel = s.draft.effortLevel;
  const choice = s.draft.inherit ? undefined : optionsFor(s.context).find((option) => option.value === value(s));
  return row(key, label, note, html`<span class="field-menu">${control.render(undefined, choice, s.saving)}</span>`);
}

const source = (model: Embedding) => (model.provider === "qm:gateway" ? "Model gateway" : "OpenAI");

function recallRow() {
  const s = states.get(RECALL)!;
  if (!s.available) return nothing;
  const models: Embedding[] = s.context.memoryEmbeddingOptions || [];
  const selected: string = s.draft.modelId || "";
  const missing = selected && !models.some((model) => model.id === selected);
  return row(
    RECALL,
    RECALL_LABEL,
    "The embedding model that finds the facts a chat needs. Recall uses the newest facts when no model is selected, the saved model is unavailable, or an embedding call fails.",
    fieldSelect({
      ariaLabel: "Recall model",
      value: selected,
      disabled: s.saving,
      onChange: (value) => s.change("modelId", value),
      options: html`<option value="" ?selected=${!selected}>Off: newest facts (recency)</option>
        ${models.map((model) => html`<option value=${model.id} ?selected=${model.id === selected}>${model.name} · ${source(model)}</option>`)}
        ${missing ? html`<option value=${selected} selected>${selected} (unavailable)</option>` : nothing}`,
    }),
  );
}

function numberRow(
  key: string,
  label: string,
  field: string,
  unit: [spoken: string, shown: string],
  step: number,
  note: (fallback: string) => string,
) {
  const s = states.get(key)!;
  if (!s.available) return nothing;
  const fallback = String(s.context[`${field}Default`] ?? "");
  return row(
    key,
    label,
    note(fallback),
    html`<label class="settings-number"
      ><input
        type="number"
        step=${step}
        placeholder=${fallback}
        aria-label=${`${label} (${unit[0]})`}
        .value=${s.draft.value}
        ?disabled=${s.saving}
        @input=${(e: Event) => s.change("value", (e.target as HTMLInputElement).value.trim())}
      />${unit[1]}</label
    >`,
  );
}

const compactionRow = () =>
  numberRow(
    COMPACTION,
    COMPACTION_LABEL,
    "compactionKeepPercent",
    ["percent", "%"],
    1,
    (fallback) =>
      `How much of the history budget stays word for word when a conversation compacts. Lower keeps less recent history word for word, but compacts less often and costs less. Empty uses ${fallback}%.`,
  );

const budgetRow = () =>
  numberRow(
    BUDGET,
    BUDGET_LABEL,
    "historyBudgetTokens",
    ["tokens", "tokens"],
    1000,
    (fallback) =>
      `The most tokens of conversation history any model sees, never more than half of its usable context window. Lower makes long conversations cheaper on per-token providers, but the model remembers less word for word. Empty uses ${Number(fallback).toLocaleString()}.`,
  );

function savedSection(
  title: string,
  id: string,
  note: string,
  keys: string[],
  labels: Record<string, string>,
  body: unknown,
) {
  const shown = keys.map((key) => states.get(key)!).filter((s) => s.available);
  if (!shown.length) return nothing;
  const dirty = shown.filter((s) => s.dirty);
  const saving = shown.some((s) => s.saving);
  const failed = shown.filter((s) => s.tone === "err");
  const status = failed.length
    ? { tone: "err", message: failed.map((s) => `${labels[s.key]}: ${s.message}`).join(" · ") }
    : (shown.find((s) => s.saving) ?? shown.find((s) => s.message));
  return settingsSection(title, body, {
    id,
    note: status?.message
      ? html`<span class=${classMap({ status: true, [status.tone || "idle"]: true })} role="status"
          >${status.message}</span
        >`
      : note,
    action: html`<button
      type="button"
      class="btn primary settings-section-save"
      data-save=${id}
      ?disabled=${saving || !dirty.length}
      @click=${() => Promise.all(dirty.map((s) => s.save()))}
    >
      Save
    </button>`,
  });
}

export const defaultModelsSection = () =>
  savedSection(
    "Default models",
    "default-models",
    "The model each kind of work uses unless someone picks another.",
    runtimeRows.map(([key]) => key),
    Object.fromEntries(runtimeRows.map(([key, label]) => [key, label])),
    runtimeRows.map(([key, label, note, inherit]) => runtimeRow(key, label, note, inherit)),
  );

export const memorySection = () =>
  savedSection(
    "Memory and history",
    "memory-history",
    "How a chat finds saved facts and how much of its history each turn keeps.",
    [RECALL, COMPACTION, BUDGET],
    { [RECALL]: RECALL_LABEL, [COMPACTION]: COMPACTION_LABEL, [BUDGET]: BUDGET_LABEL },
    html`${recallRow()}${compactionRow()}${budgetRow()}`,
  );
