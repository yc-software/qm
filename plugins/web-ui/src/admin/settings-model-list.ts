import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { X } from "lucide";
import { icon } from "../icons.ts";
import { modelGlyph } from "../model-picker.ts";
import { settingsSection } from "../settings-layout.ts";
import { saveButton, settingStatus } from "./setting-controls.ts";
import { optionsFor, runtimeRows } from "./settings-runtimes.ts";
import { states, type SettingsState } from "./settings.ts";

const defaultsUsing = (id: string) =>
  runtimeRows
    .filter(([key]) => {
      const s = states.get(key)!;
      return s.available && !s.draft.inherit && s.draft.modelId === id;
    })
    .map(([, label]) => label.toLowerCase());

function modelRow(s: SettingsState, id: string) {
  const option = optionsFor(s.context).find((candidate) => candidate.value === id);
  const name = s.catalog.find((model) => model.id === id)?.name || id;
  const uses = defaultsUsing(id);
  const note = [option?.groupLabel, id, uses.length ? "Default for " + uses.join(" and ") : ""].filter(Boolean);
  return html`<div class="settings-row model-row" data-model-row=${id}>
    ${modelGlyph(option)}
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
        @keydown=${(e: KeyboardEvent) => e.key === "Enter" && canAdd && s.add()}
      /><datalist id="webui-models-options">
        ${available.map((m) => html`<option value=${m.id}>${m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}</option>`)}
      </datalist>
      <button class="btn" type="button" id="webui-models-add-button" ?disabled=${!canAdd} @click=${() => s.add()}>
        Add
      </button>
    </div>
  </div>`;
}

export function modelListSection(s: SettingsState) {
  if (!s.available) return nothing;
  const ids: string[] = s.draft.ids || [];
  return settingsSection(
    "Models people can pick",
    html`${addRow(s, ids)}${
      ids.length
        ? repeat(
            ids,
            (id) => id,
            (id) => modelRow(s, id),
          )
        : html`<div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">No models enabled</div>
              <div class="settings-row-note">Empty, the picker shows the built-in set.</div>
            </div>
          </div>`
    }`,
    {
      id: "enabled-models",
      note: s.message ? settingStatus(s) : `${ids.length} enabled, in the order the picker shows them`,
      action: saveButton(s, "Save"),
    },
  );
}
