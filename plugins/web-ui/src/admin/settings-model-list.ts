import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { GripVertical, X } from "lucide";
import { icon } from "../icons.ts";
import { modelGlyph } from "../model-picker.ts";
import { settingsSection } from "../settings-layout.ts";
import { saveButton, settingStatus } from "./setting-controls.ts";
import { optionsFor, runtimeRows } from "./settings-runtimes.ts";
import { states, type SettingsState } from "./settings.ts";

const PREVIEW = 6;
const ARROW_STEPS: Record<string, number> = { ArrowUp: -1, ArrowDown: 1 };
let expanded = false;
let dragging = "";

const defaultsUsing = (id: string) =>
  runtimeRows
    .filter(([key]) => {
      const s = states.get(key)!;
      return s.available && !s.draft.inherit && s.draft.modelId === id;
    })
    .map(([, label]) => label.toLowerCase());

function moveRow(s: SettingsState, id: string, to: number) {
  s.move(id, to);
  document.querySelector<HTMLElement>(`[data-model-row="${CSS.escape(id)}"] .model-grip`)?.focus();
}

function modelRow(s: SettingsState, id: string, index: number, count: number) {
  const option = optionsFor(s.context).find((candidate) => candidate.value === id);
  const name = s.catalog.find((model) => model.id === id)?.name || id;
  const uses = defaultsUsing(id);
  const note = [option?.groupLabel, id, uses.length ? "Default for " + uses.join(" and ") : ""].filter(Boolean);
  return html`<div
    class="settings-row model-row"
    data-model-row=${id}
    draggable="true"
    @dragstart=${(e: DragEvent) => {
      dragging = id;
      e.dataTransfer?.setData("text/plain", id);
    }}
    @dragover=${(e: DragEvent) => dragging && e.preventDefault()}
    @drop=${(e: DragEvent) => {
      e.preventDefault();
      if (dragging) moveRow(s, dragging, index);
      dragging = "";
    }}
    @dragend=${() => (dragging = "")}
  >
    <button
      type="button"
      class="icon-btn subtle model-grip"
      aria-label=${`Move ${name}, ${index + 1} of ${count}`}
      title="Drag, or use the arrow keys, to reorder"
      @keydown=${(e: KeyboardEvent) => {
        const step = ARROW_STEPS[e.key];
        if (!step) return;
        e.preventDefault();
        moveRow(s, id, index + step);
      }}
    >
      ${icon(GripVertical, 14)}</button
    >${modelGlyph(option)}
    <div class="settings-row-copy">
      <div class="settings-row-title">${name}</div>
      <div class="settings-row-note">${note.join(" · ")}</div>
    </div>
    <button class="icon-btn subtle" type="button" aria-label=${"Remove " + id} @click=${() => s.remove(id)}>
      ${icon(X, 14)}
    </button>
  </div>`;
}

function addRow(s: SettingsState, ids: string[]) {
  const available = s.catalog.filter((m) => !ids.includes(m.id));
  const canAdd = available.some((m) => m.id === s.selected);
  const add = () => {
    expanded = true;
    s.add();
  };
  return html`<div class="settings-row">
    <div class="settings-row-copy">
      <div class="settings-row-title">Add a model</div>
      <div class="settings-row-note">Any model this deployment can run. It joins the end of the list.</div>
    </div>
    <div class="model-add">
      <input
        id="webui-models-add"
        list="webui-models-options"
        autocomplete="off"
        placeholder="Search models…"
        aria-label="Add a model"
        .value=${s.selected}
        ?disabled=${!available.length}
        @input=${(e: Event) => {
          s.selected = (e.target as HTMLInputElement).value;
          s.render();
        }}
        @keydown=${(e: KeyboardEvent) => e.key === "Enter" && canAdd && add()}
      /><datalist id="webui-models-options">
        ${available.map((m) => html`<option value=${m.id}>${m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}</option>`)}
      </datalist>
      <button class="btn" type="button" id="webui-models-add-button" ?disabled=${!canAdd} @click=${add}>Add</button>
    </div>
  </div>`;
}

export function modelListSection(s: SettingsState) {
  if (!s.available) return nothing;
  const ids: string[] = s.draft.ids || [];
  const shown = expanded ? ids : ids.slice(0, PREVIEW);
  return settingsSection(
    "Models people can pick",
    html`${addRow(s, ids)}${
      ids.length
        ? nothing
        : html`<div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">No models enabled</div>
              <div class="settings-row-note">Empty, the picker shows QM's built-in set.</div>
            </div>
          </div>`
    }${repeat(
      shown,
      (id) => id,
      (id, index) => modelRow(s, id, index, ids.length),
    )}${
      ids.length > PREVIEW
        ? html`<div class="settings-row model-list-more">
            <button
              class="settings-theme-link"
              type="button"
              aria-expanded=${expanded ? "true" : "false"}
              @click=${() => {
                expanded = !expanded;
                s.render();
              }}
            >
              ${expanded ? "Show fewer" : `Show all ${ids.length} models`}
            </button>
          </div>`
        : nothing
    }`,
    {
      id: "card-webui-models",
      note: s.message ? settingStatus(s) : `${ids.length} enabled, in the order the picker shows them`,
      action: s.dirty || s.saving ? saveButton(s, "Save") : nothing,
    },
  );
}
