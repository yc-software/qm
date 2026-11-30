import { html, nothing } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { Search, X } from "lucide";
import { icon } from "../icons.ts";
import { peopleResults } from "../people-results.ts";
import { tip } from "../tooltip.ts";
import { avatarTpl } from "../ui.ts";
import { page, draw as redraw } from "./settings.ts";
const state = {
  rows: [] as any[],
  scope: "",
  available: false,
  feature: "",
  query: "",
  open: false,
  saving: false,
  message: "",
  choices: [] as any[],
};
function feature() {
  return state.rows.find((row) => row.featureName === state.feature);
}
function label(scopeId: string): string {
  return state.choices.find((row) => row.scopeId === scopeId)?.label ?? scopeId;
}
function matches() {
  const term = state.query.trim().toLowerCase();
  if (!state.open && !term) return [];
  const row = feature();
  return state.choices
    .filter((choice) => !row?.personalOnly || choice.scopeId.startsWith("personal:"))
    .filter((choice) => !row?.enabledScopes?.includes(choice.scopeId))
    .filter((choice) => choice.label.toLowerCase().includes(term) || choice.scopeId.toLowerCase().includes(term))
    .map((choice) => ({
      principalId: choice.scopeId,
      scopeId: choice.scopeId,
      displayName: choice.label,
      type: "scope",
    }));
}
export async function loadFlags(data: any, scope: string) {
  if (state.scope !== scope) {
    state.query = "";
    state.message = "";
  }
  state.scope = scope;
  state.available = page.fullAdmin && scope.startsWith("org:") && "featureFlags" in data;
  state.rows = data.featureFlags || [];
  if (!feature()) state.feature = state.rows[0]?.featureName ?? "";
  redraw();
  if (!state.available || !page.fullAdmin) return;
  const r = await page.api("GET", "/api/scopes");
  if (state.scope !== scope || !r.ok) return;
  state.choices = (r.data.scopes || []).map((row: any) => ({ scopeId: row.scopeId, label: row.label || row.scopeId }));
  redraw();
}
async function update(scopeId: string, on: boolean) {
  if (state.saving) return;
  const scope = state.scope;
  const featureName = state.feature;
  state.saving = true;
  state.message = on ? "Enabling…" : "Disabling…";
  redraw();
  try {
    const result = await page.api("PUT", "/api/scopes/" + encodeURIComponent(scope) + "/feature-flags", {
      featureName,
      scopeId,
      on,
    });
    if (scope !== state.scope) return;
    if (!result.ok) {
      state.message = result.data?.message || "Save failed.";
      return;
    }
    const row = state.rows.find((row) => row.featureName === featureName);
    if (row)
      row.enabledScopes = on
        ? [...new Set([...(row.enabledScopes || []), scopeId])]
        : (row.enabledScopes || []).filter((id: string) => id !== scopeId);
    if (on) state.query = "";
    state.message = (on ? "Enabled for " : "Disabled for ") + label(scopeId) + ".";
  } catch {
    if (scope === state.scope) state.message = "Could not save. Try again.";
  } finally {
    state.saving = false;
    redraw();
  }
}
export function flagsCard() {
  const row = feature();
  const enabled: string[] = row?.enabledScopes || [];
  const searching = state.query.trim() !== "";
  return html`<section
    class=${classMap({ card: true, "sv-customize": true, hidden: !state.available })}
    id="card-feature-flags"
  >
    <div class="head">
      <h2>Feature flags</h2>
      <p>Enable a feature for selected scopes. Changes apply on the next turn without a restart.</p>
    </div>
    <div class="body feature-flag-editor">
      <label
        >Feature<select
          id="feature-flag-name"
          ?disabled=${state.saving}
          @change=${(e: Event) => {
            state.feature = (e.target as HTMLSelectElement).value;
            state.query = "";
            state.message = "";
            redraw();
          }}
        >
          ${state.rows.map(
            (row) =>
              html`<option value=${row.featureName} .selected=${row.featureName === state.feature}>
                ${row.label}${row.enabledScopes?.length ? ` (${row.enabledScopes.length})` : ""}
              </option>`,
          )}
        </select></label
      >
      ${row?.hint ? html`<span class="hint">${row.hint}</span>` : nothing}
      <div>
        <div class="project-member-search-row">
          ${icon(Search, 16)}<input
            id="feature-flag-search"
            type="search"
            autocomplete="off"
            aria-label=${row?.personalOnly ? "Add people" : "Add people or channels"}
            placeholder=${row?.personalOnly ? "Add people by name" : "Add people or channels by name"}
            .value=${live(state.query)}
            @focus=${() => {
              state.open = true;
              redraw();
            }}
            @blur=${() => {
              state.open = false;
              redraw();
            }}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Escape") (e.currentTarget as HTMLInputElement).blur();
            }}
            @input=${(e: Event) => {
              state.query = (e.currentTarget as HTMLInputElement).value;
              redraw();
            }}
          />
        </div>
        <div @mousedown=${(e: MouseEvent) => e.preventDefault()}>
          ${peopleResults(matches(), state.saving, (match) => void update(match.scopeId, true))}
        </div>
        ${searching && !matches().length ? html`<p class="hint">No matching people or channels.</p>` : nothing}
      </div>
      <div id="feature-flag-list" class="project-member-list">
        ${
          enabled.length
            ? repeat(
                enabled,
                (scopeId) => scopeId,
                (scopeId) =>
                  html`<div class="project-member-row">
                    ${avatarTpl({ key: scopeId, name: label(scopeId) })}
                    <span class="project-member-name" dir="auto">${label(scopeId)}</span>
                    <button
                      class="project-icon-button danger"
                      type="button"
                      aria-label=${`Disable for ${label(scopeId)}`}
                      ${tip(`Disable for ${label(scopeId)}`)}
                      ?disabled=${state.saving}
                      @click=${() => void update(scopeId, false)}
                    >
                      ${icon(X, 15)}
                    </button>
                  </div>`,
              )
            : html`<span class="hint">Not enabled for anyone yet.</span>`
        }
      </div>
    </div>
    <div class="foot"><span class="status" id="st-feature-flags">${state.message}</span></div>
  </section>`;
}
