import { html, nothing } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { Search, X } from "lucide";
import { icon } from "../icons.ts";
import { LISTED_PEOPLE, peopleResults } from "../people-results.ts";
import { loadScopeLabels, scopeName, scopePersonLabel } from "../scope-labels.ts";
import { tip } from "../tooltip.ts";
import { page, draw as redraw } from "./settings.ts";
import { errChain } from "../../../chassis/src/errors.ts";
type FlagTarget = { scopeId: string; label: string; principalId?: string };
const sources = {
  users: { path: "/api/users?view=picker", label: "people" },
  teams: { path: "/api/users?view=team-picker", label: "teams" },
  scopes: { path: "/api/scopes?view=flag-targets", label: "shared scopes" },
};
type Source = keyof typeof sources;

const state = {
  rows: [] as any[],
  scope: "",
  available: false,
  feature: "",
  query: "",
  open: false,
  saving: false,
  reads: {} as Partial<Record<Source, { pending: boolean; error?: string }>>,
  message: "",
  choices: [] as FlagTarget[],
};
function feature() {
  return state.rows.find((row) => row.featureName === state.feature);
}
function canAdd(scopeId: string, row: ReturnType<typeof feature>): boolean {
  if (scopeId === page.orgScope) return page.fullAdmin;
  if (scopeId.startsWith("personal:")) return true;
  if (scopeId.startsWith("team:")) return !!row?.teamTarget;
  return page.fullAdmin && row?.personalOnly !== true;
}
function label(scopeId: string): string {
  if (scopeId === page.orgScope) return "org-wide";
  const choice = state.choices.find((row) => row.scopeId === scopeId)?.label;
  if (choice) return choice;
  if (scopeId.startsWith("personal:")) return scopePersonLabel(scopeId);
  return scopeName(scopeId) ?? scopeId;
}
function teamTargetDetail(target: unknown): string {
  return target === "scope" ? "Team scope only" : "Team members";
}

function matches(enabled: readonly string[], row: ReturnType<typeof feature>) {
  const term = state.query.trim().toLowerCase();
  if (!state.open && !term) return [];
  const enabledScopes = new Set(enabled);
  const choices = state.choices
    .filter((choice) => canAdd(choice.scopeId, row))
    .filter((choice) => !enabledScopes.has(choice.scopeId))
    .filter((choice) =>
      [choice.label, choice.scopeId, choice.principalId].some((value) => value?.toLowerCase().includes(term)),
    )
    .sort(
      (a, b) =>
        Number(b.label.toLowerCase() === term) - Number(a.label.toLowerCase() === term) ||
        Number(b.scopeId.startsWith("personal:")) - Number(a.scopeId.startsWith("personal:")),
    );
  return (term ? choices : choices.slice(0, LISTED_PEOPLE)).map((choice) => {
    const team = choice.scopeId.startsWith("team:");
    const principal = choice.principalId !== choice.label ? choice.principalId : undefined;
    return {
      principalId: choice.scopeId,
      scopeId: choice.scopeId,
      displayName: choice.label,
      detail: team ? teamTargetDetail(row?.teamTarget) : principal,
      type: team ? "team" : "scope",
    };
  });
}
export function loadFlags(data: any, scope: string) {
  const view = page;
  if (state.scope !== scope) {
    state.query = "";
    state.open = false;
    state.message = "";
  }
  state.scope = scope;
  state.available = scope === view.orgScope && "featureFlags" in data;
  state.rows = data.featureFlags || [];
  state.choices = [{ scopeId: view.orgScope, label: "org-wide" }];
  state.reads = {};
  if (!feature()) state.feature = state.rows[0]?.featureName ?? "";
  void resolveLabels();
}

async function resolveLabels() {
  const view = page;
  if (await loadScopeLabels(feature()?.enabledScopes ?? [])) {
    if (view.current()) redraw();
  }
}

function relevantSources(row: ReturnType<typeof feature>): Source[] {
  if (row?.orgOnly) return [];
  const result: Source[] = ["users"];
  if (row?.teamTarget) result.push("teams");
  if (page.fullAdmin && !row?.personalOnly) result.push("scopes");
  return result;
}

function loadChoices() {
  if (state.available) for (const source of relevantSources(feature())) void loadSource(source);
}

async function loadSource(source: Source) {
  if (state.reads[source]) return;
  const view = page;
  const { path, label } = sources[source];
  const read = { pending: true };
  state.reads[source] = read;
  const reply = await view.api<Partial<Record<Source, FlagTarget[]>> & { message?: string }>("GET", path);
  if (!view.current() || state.reads[source] !== read) return;
  state.reads[source] = {
    pending: false,
    error: reply.ok ? undefined : reply.data?.message || `Could not load ${label} (HTTP ${reply.status}).`,
  };
  if (reply.ok)
    state.choices.push(...(reply.data?.[source] ?? []).filter((choice) => choice.scopeId !== view.orgScope));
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
    if (featureName === "team_scopes" && scopeId === scope) {
      delete state.reads.teams;
      state.choices = state.choices.filter((choice) => !choice.scopeId.startsWith("team:"));
    }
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
  const activeSources = relevantSources(row);
  const targetLabel = new Intl.ListFormat("en", { type: "disjunction" }).format(
    activeSources.map((key) => sources[key].label),
  );
  const loadError = activeSources
    .map((key) => state.reads[key]?.error)
    .filter(Boolean)
    .join(" ");
  const loading = activeSources.some((key) => state.reads[key]?.pending);
  const orgEnable = enabled.includes(page.orgScope)
    ? nothing
    : html`<button type="button" class="btn" ?disabled=${state.saving} @click=${() => void update(page.orgScope, true)}>
        Enable org-wide
      </button>`;
  const results = matches(enabled, row);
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
            void resolveLabels();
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
                  html`<span class="scope-chip" title=${scopeId}>
                    <span dir="auto">${label(scopeId)}</span>
                    ${
                      page.fullAdmin || row?.orgOnly || scopeId.startsWith("personal:") || scopeId.startsWith("team:")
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
      ${
        row?.orgOnly
          ? orgEnable
          : html`<div>
              <div class="project-member-search-row">
                ${icon(Search, 16)}<input
                  id="feature-flag-search"
                  type="search"
                  autocomplete="off"
                  aria-label=${`Add ${targetLabel}`}
                  placeholder=${`Add ${targetLabel} by name`}
                  .value=${live(state.query)}
                  @focus=${() => {
                    state.open = true;
                    void loadChoices();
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
                    void loadChoices();
                    redraw();
                  }}
                />
              </div>
              <div @mousedown=${(e: MouseEvent) => e.preventDefault()}>
                ${peopleResults(results, state.saving, (match) => void update(match.scopeId, true))}
              </div>
              ${
                searching && !loading && !loadError && !results.length
                  ? html`<p class="hint">No matching ${targetLabel}.</p>`
                  : nothing
              }
            </div>`
      }
    </div>
    <div class="foot">
      ${loadError ? html`<span class="status" role="alert">${loadError}</span>` : nothing}
      <span class="status" id="st-feature-flags">${state.message}</span>
    </div>
  </section>`;
}
