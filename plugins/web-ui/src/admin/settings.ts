import { html, render, nothing } from "lit";
import { VIEW_TITLE, type AdminPage } from "./sections.ts";
import { pageHeader, skeletonCards } from "./shared.ts";
import { reviewChange } from "./setting-controls.ts";
import { SettingState, putSetting } from "./setting-state.ts";
import {
  credentialsCard,
  keychainCard,
  loadCredentials,
  credentialActions,
  credentialState,
} from "./settings-credentials.ts";
import { providersSection, useProviders, loadProviders } from "./settings-providers.ts";
import { flagsSection, loadFlags } from "./settings-flags.ts";
import { decisionsSections, loadDecisions } from "./settings-decisions.ts";
import { brandingSection } from "./settings-branding.ts";
import { appHandleSection, appHandleError } from "./settings-app-handle.ts";
import { defaultModelsSection, memorySection } from "./settings-runtimes.ts";
import { soulSection } from "./settings-soul.ts";
import { modelListSection } from "./settings-model-list.ts";
import { errMessage } from "../../../chassis/src/errors.ts";

type Model = { id: string; name?: string };
type Data = Record<string, any>;
const runtimeKeys = ["runtime", "cron-runtime", "subagent-runtime", "fallback-runtime"];
export const RECALL = "memory-embedding-model";
export const COMPACTION = "compaction-keep-percent";
export const BUDGET = "history-budget-tokens";
const modelKeys = [...runtimeKeys, RECALL, COMPACTION, BUDGET, "webui-models"];
const runtimeReadKey = (key: string) => key.replace(/-runtime$/, "Runtime");
export class SettingsState extends SettingState {
  context: Data = {};
  selected = "";
  editing = false;
  showHistory = false;
  history: Data[] = [];
  collect(_validate = true): Data {
    if (_validate && this.key === "soul" && (this.draft.content || "").length > 100000)
      throw new Error("Maximum length reached");
    if (this.key !== "runtime" && runtimeKeys.includes(this.key)) {
      if (this.draft.inherit) return { inherit: true };
      const { inherit: _inherit, ...selection } = this.draft;
      return structuredClone(selection);
    }
    if (this.key === RECALL) return { modelId: this.draft.modelId || null };
    if (this.key === COMPACTION) return { percent: this.draft.value || null };
    if (this.key === BUDGET) return { tokens: this.draft.value || null };
    if (this.key === "app-handle") {
      const handle = String(this.draft.handle || "").trim();
      const error = _validate ? appHandleError(handle) : undefined;
      if (error) throw new Error(error);
      return { handle };
    }
    if (this.key === "branding")
      return Object.fromEntries(Object.entries(this.draft).map(([key, value]) => [key, String(value).trim()]));
    return structuredClone(this.draft);
  }
  get catalog(): Model[] {
    return [...(this.context.baseModelOptions || [])].filter(
      (m: any, i, all) => m?.id && all.findIndex((x: any) => x?.id === m.id) === i,
    ) as Model[];
  }
  change(field: string, value: unknown) {
    this.draft[field] = value;
    this.changed();
  }
  changed() {
    this.message = this.dirty ? "Unsaved changes" : "";
    this.tone = "";
    this.render();
  }
  commit(body: Data) {
    this.baseline = JSON.stringify(body);
    this.saving = false;
    this.changed();
  }
  save = () => saveSetting(this);
  add() {
    if (this.selected && !this.draft.ids.includes(this.selected)) this.draft.ids.push(this.selected);
    this.selected = "";
    this.changed();
  }
  remove(id: string) {
    this.draft.ids = this.draft.ids.filter((x: string) => x !== id);
    this.changed();
  }
}
export const states = new Map(
  [...modelKeys, "soul", "branding", "app-handle"].map((key) => [key, new SettingsState(key)]),
);
export let page: AdminPage;
let savedBranding: Data = {};
const scopeUrl = (query = "") => "/api/scopes/" + encodeURIComponent(page.orgScope) + query;
export function draw() {
  if (page?.host.isConnected) render(template(), page.host);
}
for (const s of states.values()) s.render = draw;
credentialState.render = draw;

export function load(data: Data, scope: string, only?: string) {
  for (const [key, s] of states) {
    if (only && only !== key) continue;
    s.context = data;
    if (key === "branding") {
      s.draft = {
        accent: data.branding?.accent || "",
        mark: data.branding?.mark || "",
        selfLabel: data.branding?.selfLabel || "",
        orgName: data.branding?.orgName || "",
        markUrl: data.branding?.markUrl || "",
        supportSlackUrl: data.branding?.supportSlackUrl || "",
      };
      s.available = scope.startsWith("org:") && "branding" in data;
    } else if (key === "app-handle") {
      s.draft = { handle: data.appHandle || "" };
      s.available = scope.startsWith("org:") && "appHandle" in data;
    } else if (key === RECALL) {
      s.draft = { modelId: data.memoryEmbeddingModel || "" };
      s.available = scope.startsWith("org:") && "memoryEmbeddingModel" in data;
    } else if (key === COMPACTION) {
      s.draft = { value: data.compactionKeepPercent ? String(data.compactionKeepPercent) : "" };
      s.available = scope.startsWith("org:") && "compactionKeepPercent" in data;
    } else if (key === BUDGET) {
      s.draft = { value: data.historyBudgetTokens ? String(data.historyBudgetTokens) : "" };
      s.available = scope.startsWith("org:") && "historyBudgetTokens" in data;
    } else if (key === "soul") {
      s.draft = { content: data.soul || "", expectedVersion: data.soulVersion || 0 };
      s.history = data.soulHistory || [];
      s.editing = false;
      s.available = true;
    } else {
      s.available =
        scope.startsWith("org:") &&
        !!data.baseModelOptions?.length &&
        (!runtimeKeys.includes(key) || (!!data.baseModelDefault && runtimeReadKey(key) in data));
      const runtime = data[runtimeReadKey(key)];
      s.draft = runtimeKeys.includes(key)
        ? {
            ...(key !== "runtime" ? { inherit: !runtime } : {}),
            modelId: runtime?.modelId || data.baseModel || data.baseModelDefault || "",
            effortLevel: runtime?.effortLevel || "auto",
            fastMode: runtime?.fastMode === true,
          }
        : { ids: (data.webuiModels || []).filter(Boolean) };
      s.selected = "";
    }
    s.saving = false;
    s.baseline = JSON.stringify(s.collect(false));
    s.changed();
  }
}
function updateCatalog(data: Data) {
  for (const s of states.values()) s.context = { ...s.context, ...data };
  draw();
}
function refreshSoul(data: Data) {
  const s = states.get("soul")!;
  s.draft.expectedVersion = data.soulVersion || 0;
  s.baseline = JSON.stringify({ content: data.soul || "", expectedVersion: s.draft.expectedVersion });
  s.history = data.soulHistory || [];
  s.changed();
}

async function freshSoul(current: () => boolean) {
  const fresh = await page.api("GET", scopeUrl("?view=customize"));
  return current() ? fresh : null;
}

async function saveSetting(s: SettingsState) {
  let body: Data;
  try {
    body = s.collect();
  } catch (err) {
    return Object.assign(s, {
      message: errMessage(err, "Could not save."),
      tone: "err",
    }).render();
  }
  const view = page;
  const branding = s.key === "branding" ? { ...savedBranding, ...body } : body;
  const r = await putSetting(view, view.orgScope, s, s.key, branding);
  if (!r) return;
  if (!r.ok) {
    if (s.key !== "soul" || r.status !== 409) return;
    const fresh = await freshSoul(view.current);
    if (fresh?.ok) refreshSoul(fresh.data);
    return Object.assign(s, {
      message: "SOUL changed; latest revision loaded and your draft was preserved.",
      tone: "err",
    }).render();
  }
  s.commit(body);
  if (s.key === "branding") {
    savedBranding = branding;
    if (![...states.values()].some((x) => x.available && x.dirty)) location.reload();
  }
  if (s.key !== "soul") return;
  const fresh = await freshSoul(view.current);
  if (!fresh) return;
  if (!fresh.ok)
    return Object.assign(s, {
      message: "Saved, but the latest version could not be refreshed.",
      tone: "warn",
    }).render();
  refreshSoul(fresh.data);
  if (!s.dirty) Object.assign(s, { message: "Saved", tone: "ok" }).render();
}

export async function restoreSoul(revision: Data) {
  const s = states.get("soul")!;
  const view = page;
  const draftBefore = JSON.stringify(s.collect(false));
  const expectedVersion = s.draft.expectedVersion;
  const confirmed = await reviewChange({
    title: "Restore SOUL version " + revision.version + "?",
    subtitle: "The saved instructions from this revision will replace the current SOUL.",
    facts: [
      ["Scope", "Organization · " + view.org],
      ["Current", "Version " + expectedVersion],
      ["Restore", "Version " + revision.version],
    ],
    warning: "This does not erase history. A new revision will be created, and future turns will use it immediately.",
    confirmLabel: "Restore version " + revision.version,
    danger: true,
  });
  if (!confirmed || !view.current()) return;
  Object.assign(s, { saving: true, message: "Restoring…", tone: "saving" }).render();
  const r = await view.api("PUT", scopeUrl("/soul"), { content: revision.content, expectedVersion });
  s.saving = false;
  if (!view.current()) return;
  if (!r.ok) {
    if (r.status === 409) {
      const fresh = await freshSoul(view.current);
      if (fresh?.ok) refreshSoul(fresh.data);
    }
    const message =
      r.status === 409
        ? "SOUL changed; latest revision loaded and your draft was preserved."
        : r.data?.message || "Restore failed.";
    return Object.assign(s, { message, tone: "err" }).render();
  }
  const fresh = await freshSoul(view.current);
  if (!fresh) return;
  if (!fresh.ok)
    return Object.assign(s, {
      message: "Restored, but the latest version could not be refreshed.",
      tone: "warn",
    }).render();
  if (JSON.stringify(s.collect(false)) === draftBefore) load(fresh.data, view.orgScope, "soul");
  else refreshSoul(fresh.data);
  if (!s.dirty)
    Object.assign(s, { message: "Version " + revision.version + " restored as a new revision", tone: "ok" }).render();
}

async function refreshCatalog(view: AdminPage, data: Data) {
  const fresh = await view.api("GET", scopeUrl("?view=" + encodeURIComponent(view.view) + "&catalog=refresh"));
  if (!fresh.ok || !view.current()) return;
  const merge = (target: Model[], incoming: Model[] = []) => {
    for (const model of incoming) {
      const at = target.findIndex((candidate) => candidate.id === model.id);
      if (at < 0) target.push(model);
      else target[at] = model;
    }
  };
  merge((data.baseModelOptions ||= []), fresh.data.baseModelOptions);
  updateCatalog(data);
}

let status = "";
let loading = false;
export async function mount(next: AdminPage) {
  page = next;
  status = "";
  useProviders({ page: next, redraw: draw, refresh: refreshProviders });
  if (next.view === "credentials") return void loadCredentials(next);
  loading = true;
  draw();
  if (next.view === "models") void loadProviders();
  const r = await next.api("GET", scopeUrl("?view=" + encodeURIComponent(next.view)));
  if (!next.current()) return;
  loading = false;
  if (!r.ok) status = r.status === 403 ? "You don't administer this scope." : r.data?.message || "Failed to load.";
  if (r.ok && next.view === "models") for (const key of modelKeys) load(r.data, next.orgScope, key);
  if (r.ok && next.view === "customize") {
    savedBranding = r.data.branding || {};
    load(r.data, next.orgScope, "soul");
    load(r.data, next.orgScope, "branding");
    load(r.data, next.orgScope, "app-handle");
    loadDecisions(r.data, next.orgScope);
    void loadFlags(r.data, next.orgScope);
  }
  draw();
  if (r.ok && r.data.modelCatalogRefreshing) void refreshCatalog(next, r.data);
}

async function refreshProviders() {
  const view = page;
  await loadProviders();
  if (view.view !== "models") return;
  const fresh = await view.api("GET", scopeUrl("?view=models"));
  if (fresh.ok && view.current()) updateCatalog(fresh.data);
}

function template() {
  const view = page.view;
  const s = (key: string) => states.get(key)!;
  const cards: Data = {
    models: () => [defaultModelsSection(), modelListSection(s("webui-models")), providersSection(), memorySection()],
    credentials: () => [credentialsCard(), keychainCard()],
    customize: () => [
      soulSection(s("soul")),
      brandingSection(s("branding")),
      appHandleSection(s("app-handle")),
      flagsSection(),
      decisionsSections(),
    ],
  };
  if (loading)
    return html`${pageHeader({})}
      <div id="view-governance">${skeletonCards(`Loading ${(VIEW_TITLE[view] || view).toLowerCase()}…`, 3)}</div>`;
  return html`${pageHeader({ actions: view === "credentials" ? credentialActions() : nothing })}
    <div id="view-governance">
      <div class="settings-sections">
        ${status ? html`<p class="hint" role="status">${status}</p>` : nothing}${cards[view]()}
      </div>
    </div>`;
}
