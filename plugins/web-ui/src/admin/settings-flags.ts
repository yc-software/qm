import { html, nothing } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { Search, X } from "lucide";
import { icon } from "../icons.ts";
import { LISTED_PEOPLE, peopleResults } from "../people-results.ts";
import { tip } from "../tooltip.ts";
import { page, draw as redraw } from "./settings.ts";
import { errChain } from "../../../chassis/src/errors.ts";
type FlagTarget = { scopeId: string; label: string; principalId?: string };

const state = {
  rows: [] as any[],
  scope: "",
  available: false,
  feature: "",
  query: "",
  open: false,
  saving: false,
  loading: false,
  message: "",
  loadError: "",
  choices: [] as FlagTarget[],
};
function feature() {
  return state.rows.find((row) => row.featureName === state.feature);
}
function peopleOnly(): boolean {
  return !page.fullAdmin || feature()?.personalOnly === true;
}
function label(scopeId: string): string {
  return state.choices.find((row) => row.scopeId === scopeId)?.label ?? scopeId;
}
function matches(enabled: readonly string[], personal: boolean) {
  const term = state.query.trim().toLowerCase();
  if (!state.open && !term) return [];
  const enabledScopes = new Set(enabled);
  return state.choices
    .filter((choice) => !personal || choice.scopeId.startsWith("personal:"))
    .filter((choice) => !enabledScopes.has(choice.scopeId))
    .filter((choice) =>
      [choice.label, choice.scopeId, choice.principalId].some((value) => value?.toLowerCase().includes(term)),
    )
    .slice(0, LISTED_PEOPLE)
    .map((choice) => ({
      principalId: choice.scopeId,
      scopeId: choice.scopeId,
      displayName: choice.label,
      detail: choice.principalId !== choice.label ? choice.principalId : undefined,
      type: "scope",
    }));
}
export async function loadFlags(data: any, scope: string) {
  const view = page;
  if (state.scope !== scope) {
    state.query = "";
    state.open = false;
    state.message = "";
  }
  state.scope = scope;
  state.available = scope === view.orgScope && "featureFlags" in data;
  state.rows = data.featureFlags || [];
  state.choices = [];
  state.loading = state.available;
  state.loadError = "";
  if (!feature()) state.feature = state.rows[0]?.featureName ?? "";
  redraw();
  if (!state.available) return;
  const scopesRead = view.fullAdmin
    ? view.api<{ scopes?: FlagTarget[]; message?: string }>("GET", "/api/scopes")
    : undefined;
  const roster = await view.api<{ users?: FlagTarget[]; message?: string }>("GET", "/api/users?view=picker");
  if (!view.current()) return;
  if (roster.ok) state.choices = roster.data?.users || [];
  else state.loadError = roster.data?.message || `Could not load people (HTTP ${roster.status}).`;
  state.loading = !!scopesRead;
  redraw();
  if (!scopesRead) return;
  const scopes = await scopesRead;
  if (!view.current()) return;
  if (scopes.ok) {
    state.choices = [
      ...state.choices,
      ...(scopes.data?.scopes || [])
        .filter((row) => !row.scopeId.startsWith("personal:"))
        .map(({ scopeId, label }) => ({ scopeId, label: label || scopeId })),
    ];
  } else {
    const error = scopes.data?.message || `Could not load scopes (HTTP ${scopes.status}).`;
    state.loadError = [state.loadError, error].filter(Boolean).join(" ");
  }
  state.loading = false;
  redraw();
}
async function update(scopeId: string, on: boolean) {
  if (state.saving) return;
  const view = page;
  const scope = state.scope;
  const featureName = state.feature;
  state.saving = true;
  state.message = on ? "Enabling…" : "Disabling…";
  redraw();
  try {
    const result = await view.api("PUT", "/api/scopes/" + encodeURIComponent(scope) + "/feature-flags", {
      featureName,
      scopeId,
      on,
    });
    if (!view.current()) return;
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
  } catch (error) {
    if (view.current()) state.message = "Could not save: " + errChain(error);
  } finally {
    state.saving = false;
    redraw();
  }
}
export function flagsCard() {
  const row = feature();
  const enabled: string[] = row?.enabledScopes || [];
  const searching = state.query.trim() !== "";
  const peoplePicker = peopleOnly();
  const results = matches(enabled, peoplePicker);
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
      <div id="feature-flag-list" class="feature-flag-pills">
        ${
          enabled.length
            ? repeat(
                enabled,
                (scopeId) => scopeId,
                (scopeId) =>
                  html`<span class="scope-chip">
                    <span dir="auto">${label(scopeId)}</span>
                    ${
                      page.fullAdmin || scopeId.startsWith("personal:")
                        ? html`<button
                            class="chip-x"
                            type="button"
                            aria-label=${`Disable for ${label(scopeId)}`}
                            ${tip(`Disable for ${label(scopeId)}`)}
                            ?disabled=${state.saving}
                            @click=${() => void update(scopeId, false)}
                          >
                            ${icon(X, 12)}
                          </button>`
                        : nothing
                    }
                  </span>`,
              )
            : html`<span class="hint">Not enabled for anyone yet.</span>`
        }
      </div>
      <div>
        <div class="project-member-search-row">
          ${icon(Search, 16)}<input
            id="feature-flag-search"
            type="search"
            autocomplete="off"
            aria-label=${peoplePicker ? "Add people" : "Add people or channels"}
            placeholder=${peoplePicker ? "Add people by name" : "Add people or channels by name"}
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
          ${peopleResults(results, state.saving, (match) => void update(match.scopeId, true))}
        </div>
        ${
          searching && !state.loading && !state.loadError && !results.length
            ? html`<p class="hint">${peoplePicker ? "No matching people." : "No matching people or channels."}</p>`
            : nothing
        }
      </div>
    </div>
    <div class="foot">
      ${state.loadError ? html`<span class="status" role="alert">${state.loadError}</span>` : nothing}
      <span class="status" id="st-feature-flags">${state.message}</span>
    </div>
  </section>`;
}
