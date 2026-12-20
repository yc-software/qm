import { reportHandledError } from "./browser-errors";
import { isSharedChatScope } from "../../chassis/src/shared-chat-scope";
import { previewFile } from "./file-open.ts";
import { sharedScopeGlyph } from "./people-results";
import { html, nothing, render, type TemplateResult } from "lit";
import {
  ArrowLeft,
  Bot,
  Boxes,
  Files,
  Hash,
  Lock,
  MessageSquare,
  Plus,
  Rocket,
  Search,
  User,
  Users,
  type IconNode,
} from "lucide";
import {
  isSharedScopeId,
  sharedContextLabel,
  type CoreContext,
  type CoreSession,
  fetchScopePins,
  setScopePin,
} from "./core-bridge";
import { api, fileContentUrl } from "./core-fetch";
import { pinToggleButton } from "./app-pins";
import { UI_BASE } from "./deep-link";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import { actionSnippet, fieldSelect, formatBytes, menuSelect, relTime } from "./ui";
import { chatSurfaceMark } from "./surface-mark";
import { icon } from "./icons";
import { appState, replacePanePreservingFocus, switchView, syncUrlFromState } from "./shell";
import { botRailLayout, personasState, type View } from "./shell-state";
import { groupDmTitle, loadScopeSessions, openSession, refreshSessions, sessionsState, startNewChat } from "./sessions";
import { activityOf, sidebarSessions, surfaceOf } from "./session-list";
import type { WebhookView } from "./webhooks";
import type { CronView } from "./crons";
import { cronRunSummary, cronRunSummaryTitle, cronScheduleSummary } from "./cron-format";
import { ambientPolicySection, loadAmbientPolicy, resetAmbientPolicy } from "./ambient-policy";
import { contextModelSection, loadContextModel, resetContextModel } from "./context-model";
import { channelHeaderSection, loadChannelHeader, resetChannelHeader } from "./channel-header";
import { tip } from "./tooltip";
import { scopeName } from "./scope-labels";
import { groupAvatarStackTpl } from "./group-avatars";
import { browseChannel, browsedScope } from "./channel-details";
import { channelBotAvatar, channelOthers, channelTitle, currentChannels, type Channel } from "./channels";

interface ScopeFile {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
  createdAt: number;
  openable: boolean;
}
interface ScopeApp {
  id: string;
  name: string;
  status: string;
  permission: "read" | "write";
  currentVersion: number;
}
interface ScopeSkill {
  id: string;
  name: string;
  description: string;
  status: string;
}
export interface ScopeResourcesView {
  bots: Array<{ id: string; name: string }>;
  files: ScopeFile[];
  webhooks: WebhookView[];
  crons: CronView[];
  apps: ScopeApp[];
  skills: ScopeSkill[];
  manageable: boolean;
}

export const contextsState = {
  list: [] as CoreContext[],
  loaded: false,
  loadedAt: 0,
  selected: null as string | null,
  resources: null as ScopeResourcesView | null,
  resourcesScope: null as string | null,
  resourcesLoading: false,
  resourcesNotice: "",
  pins: [] as CoreSession[],
  pinsScope: null as string | null,
  canPin: false,
  pinsBusyId: null as string | null,
};

let contextsLoading = false;
let contextsNotice = "";
let contextsFetchSeq = 0;
let contextsQuery = "";
let contextsWorkspaceFilter: "active" | "all" = "active";
let browseTab: "channels" | "direct" = "channels";

async function fetchContexts(): Promise<CoreContext[]> {
  const fetchSeq = ++contextsFetchSeq;
  const result = await api<{ contexts: CoreContext[] }>("/api/contexts").catch((error: unknown) => {
    if (fetchSeq !== contextsFetchSeq) return null;
    throw error;
  });
  if (!result || fetchSeq !== contextsFetchSeq) return contextsState.list;
  contextsState.list = result.contexts ?? [];
  contextsState.loaded = true;
  contextsState.loadedAt = Date.now();
  return contextsState.list;
}

export function resetContextsState(): void {
  contextsState.list = [];
  contextsState.loaded = false;
  contextsState.loadedAt = 0;
  contextsState.selected = null;
  browseTab = "channels";
  contextsState.resources = null;
  contextsState.resourcesScope = null;
  contextsState.resourcesLoading = false;
  contextsState.resourcesNotice = "";
  contextsState.pins = [];
  contextsState.pinsScope = null;
  contextsState.canPin = false;
  contextsState.pinsBusyId = null;
  contextsNotice = "";
  contextsFetchSeq++;
  contextsQuery = "";
  contextsWorkspaceFilter = "active";
}

export async function renderContexts(): Promise<void> {
  if (appState.currentView !== "contexts") return;
  const seq = appState.viewRenderSeq;
  contextsNotice = "";
  contextsLoading = true;
  drawContexts();
  try {
    await Promise.all([
      fetchContexts(),
      refreshSessions({ silent: true }),
      contextsState.selected ? loadScopeSessions(contextsState.selected) : null,
    ]);
    if (seq !== appState.viewRenderSeq || appState.currentView !== "contexts") return;
  } catch (e) {
    if (seq !== appState.viewRenderSeq || appState.currentView !== "contexts") return;
    contextsNotice = errMessage(e, "Failed to load contexts.");
  }
  contextsLoading = false;
  if (contextsState.selected && contextsState.list.some((c) => c.scopeId === contextsState.selected)) {
    if (contextsState.resourcesScope !== contextsState.selected) {
      void loadScopeResources(contextsState.selected);
      void loadAmbientPolicy(contextsState.selected, drawContexts);
      void loadChannelHeader(contextsState.selected, drawContexts);
    }
    if (contextsState.pinsScope !== contextsState.selected) {
      void loadScopePins(contextsState.selected);
    }
    void loadContextModel(contextsState.selected, drawContexts);
  }
  drawContexts();
}

function contextMeta(c: CoreContext): { title: string; sub: string; glyph: IconNode } {
  if (c.kind === "personal") {
    return { title: "Personal", sub: "Just you. Your web chats and DMs with the agent live here.", glyph: User };
  }
  if (c.kind === "group") {
    return {
      title: sharedContextLabel(c.scopeId, c.name) ?? "Group DM",
      sub: "Shared with everyone in this group conversation.",
      glyph: Users,
    };
  }
  return {
    title: sharedContextLabel(c.scopeId, c.name) ?? "Channel",
    sub: "Shared with everyone in this channel.",
    glyph: Hash,
  };
}

let contextsInFlight: Promise<CoreContext[]> | null = null;

export function ensureContexts(force = false): Promise<CoreContext[]> {
  if (contextsState.loaded && !force) return Promise.resolve(contextsState.list);
  if (contextsInFlight && !force) return contextsInFlight;
  const settle = (): CoreContext[] => {
    if (contextsInFlight === pending) contextsInFlight = null;
    return contextsState.list;
  };
  const pending: Promise<CoreContext[]> = fetchContexts().then(settle, (error: unknown) => {
    reportHandledError("web:contexts", error);
    return settle();
  });
  contextsInFlight = pending;
  return pending;
}

export function personalScopeId(): string | null {
  return contextsState.list.find((c) => c.kind === "personal")?.scopeId ?? null;
}

export function resolveContextScope(contexts: readonly CoreContext[], slug: string): string | null {
  if (isSharedScopeId(slug)) {
    return contexts.some((context) => context.scopeId === slug) ? slug : null;
  }
  const me = appState.me;
  const own = me && contexts.some((context) => context.scopeId === me.personalScope);
  return own && me.user.includes("@") && me.user.split("@")[0]!.toLowerCase() === slug.toLowerCase()
    ? me.personalScope
    : null;
}

function metaForScope(scopeId: string | null, fallbackName?: string | null): { title: string; glyph: IconNode } {
  const c = scopeId ? contextsState.list.find((x) => x.scopeId === scopeId) : undefined;
  if (c) {
    const { title, glyph } = contextMeta(c);
    return { title, glyph };
  }
  const shared = sharedContextLabel(scopeId, fallbackName ?? scopeName(scopeId));
  if (shared) return { title: shared, glyph: sharedScopeGlyph(scopeId) };
  if (scopeId?.startsWith("personal:") && scopeId !== personalScopeId())
    return { title: "Shared personal space", glyph: User };
  return { title: fallbackName?.trim() || "Personal", glyph: User };
}

export function scopeTitle(scopeId: string | null, fallbackName?: string | null): string {
  return metaForScope(scopeId, fallbackName).title;
}

export function contextScope(session: Pick<CoreSession, "scopeId">): string | null {
  return isSharedChatScope(session.scopeId) ? null : session.scopeId;
}

export function scopeCrumb(scopeId: string | null, fallbackName?: string | null): string | null {
  if (!scopeId || scopeId.startsWith("personal:")) return null;
  return scopeTitle(scopeId, fallbackName);
}

export function scopeGlyph(scopeId: string | null, fallbackName?: string | null): IconNode {
  return metaForScope(scopeId, fallbackName).glyph;
}

export function scopeChip(scopeId: string | null, fallbackName?: string | null): TemplateResult {
  const { title, glyph } = metaForScope(scopeId, fallbackName);
  return html`<span class="scope-chip" ${tip(`In ${title}`)}
    >${icon(glyph, 12)}<span dir="auto">${title.replace(/^#/, "")}</span></span
  >`;
}

export function scopeFilterControl(current: string | null, onSelect: (scopeId: string | null) => void): TemplateResult {
  return menuSelect({
    value: current,
    prefix: "Filter by: ",
    ariaLabel: "Filter by context",
    className: "scope-filter",
    onSelect,
    options: [
      { value: null, label: "All contexts", glyph: Boxes },
      ...contextsState.list.map((c) => ({
        value: c.scopeId,
        label: contextMeta(c).title,
        glyph: contextMeta(c).glyph,
      })),
    ],
  });
}

function sessionsIn(scopeId: string): CoreSession[] {
  return sidebarSessions(sessionsState.list)
    .filter((s) => s.scopeId === scopeId && !s.archived)
    .sort((a, b) => activityOf(b) - activityOf(a));
}

export function drawContexts(): void {
  if (appState.currentView !== "contexts" || !appState.mainEl) return;
  const host = document.createElement("div");
  host.className = "pane contexts-pane";
  const selected = contextsState.selected
    ? contextsState.list.find((c) => c.scopeId === contextsState.selected)
    : undefined;
  render(selected ? detailTpl(selected) : gridTpl(), host);
  replacePanePreservingFocus(host);
}

function inBrowseTab(context: CoreContext, tab = browseTab): boolean {
  return (context.kind === "channel") === (tab === "channels");
}

function browseContexts(): CoreContext[] {
  const listed = new Set(contextsState.list.map((context) => context.scopeId));
  const unlisted = currentChannels()
    .filter((channel) => !listed.has(channel.scopeId))
    .map((channel): CoreContext => ({
      scopeId: channel.scopeId,
      kind: channel.kind,
      name: channel.name,
      sessionCount: channel.sessions.length,
      lastActivityAt: channel.at || null,
      groupMembers: [...channel.members],
    }));
  return [...contextsState.list, ...unlisted];
}

function browseTabsTpl(): TemplateResult {
  const here = (tab: typeof browseTab, label: string, glyph: IconNode): TemplateResult => {
    const count = browseContexts().filter((context) => inBrowseTab(context, tab)).length;
    const shown = browseTab === tab;
    return html`<button
      type="button"
      class=${shown ? "active" : ""}
      aria-current=${shown ? "page" : nothing}
      @click=${() => {
        browseTab = tab;
        if (!shown) browseChannel(null);
      }}
    >
      ${icon(glyph, 14)}${label}${count ? html`<span>${count}</span>` : nothing}
    </button>`;
  };
  const elsewhere: Array<[string, IconNode, View, number]> = [
    ["Bots", Bot, "personas", personasState.list.length],
    ["Apps", Rocket, "apps", 0],
    ["Skills", Boxes, "skills", 0],
    ["Files", Files, "files", 0],
  ];
  return html`<nav class="browse-tabs" aria-label="Browse">
    ${here("channels", "Channels", Hash)}
    ${elsewhere.map(
      ([label, glyph, view, count]) =>
        html`<button type="button" @click=${() => switchView(view)}>
          ${icon(glyph, 14)}${label}${count ? html`<span>${count}</span>` : nothing}
        </button>`,
    )}
    ${here("direct", "Direct messages", MessageSquare)}
  </nav>`;
}

function gridTpl(): TemplateResult {
  const browse = botRailLayout();
  const status = contextsNotice || (contextsLoading && contextsState.list.length === 0 ? "Loading contexts…" : "");
  const q = contextsQuery.trim().toLowerCase();
  const channels = new Map(browse ? currentChannels().map((channel) => [channel.scopeId, channel]) : []);
  const matches = (context: CoreContext) => {
    const meta = contextMeta(context);
    const channel = channels.get(context.scopeId);
    const title = channel ? channelTitle(channel) : meta.title;
    if (q && !`${title} ${meta.sub}`.toLowerCase().includes(q)) return false;
    if (browse) return inBrowseTab(context);
    return contextsWorkspaceFilter === "all" || context.kind === "personal" || Boolean(context.sessionCount);
  };
  const contexts = (browse ? browseContexts() : contextsState.list).filter(matches);
  const groupOf = (context: CoreContext) => (context.kind === "personal" ? "personal" : "shared");
  const groups = [
    { key: "personal", label: "Personal" },
    { key: "shared", label: "Shared" },
  ]
    .map((g) => ({ ...g, items: contexts.filter((context) => groupOf(context) === g.key) }))
    .filter((g) => g.items.length > 0);
  let what = "contexts";
  if (browse) what = browseTab === "channels" ? "channels" : "direct messages";
  const filtered = Boolean(q);
  let contextList: TemplateResult | typeof nothing = nothing;
  if (contexts.length && browse)
    contextList = html`<div class="project-list">
      ${contexts.map((context) => contextRow(context, channels.get(context.scopeId), true))}
    </div>`;
  else if (contexts.length)
    contextList = html`<div class="project-list">
      ${groups.map(
        (g) =>
          html`<section class="project-group">
            <div class="project-group-head">
              ${g.label} <span class="project-group-count">· ${g.items.length}</span>
            </div>
            ${g.items.map((context) => contextRow(context, channels.get(context.scopeId), false))}
          </section>`,
      )}
    </div>`;
  else if (!contextsLoading) {
    contextList = html`<div class="empty compact project-empty">
      ${filtered ? `No ${what} match your search.` : `No ${what} yet.`}
    </div>`;
  }
  return html`
    <div class="project-grid-content">
      <div class="list-page-head">
        <h1 class="pane-title">${browse ? "Browse" : "Contexts"}</h1>
        <label class="list-search"
          >${icon(Search, 16)}<span class="sr-only">Search ${what}</span
          ><input
            data-focus-key="contexts-search"
            type="search"
            aria-label=${`Search ${what}`}
            placeholder=${`Search ${what}…`}
            .value=${contextsQuery}
            @input=${(event: InputEvent) => {
              contextsQuery = (event.currentTarget as HTMLInputElement).value;
              drawContexts();
            }}
        /></label>
      </div>
      <div class="list-toolbar ${browse ? "browse-toolbar" : ""}">
        ${
          browse
            ? browseTabsTpl()
            : html`<label class="list-select"
                ><span>Show</span>${fieldSelect({
                  compact: true,
                  value: contextsWorkspaceFilter,
                  onChange: (value) => {
                    contextsWorkspaceFilter = value as typeof contextsWorkspaceFilter;
                    drawContexts();
                  },
                  options: [
                    html`<option value="active">Active only</option>`,
                    html`<option value="all">Everything</option>`,
                  ],
                })}</label
              >`
        }
      </div>
      ${status ? html`<div class="status">${status}</div>` : nothing} ${contextList}
    </div>
  `;
}

function contextRow(c: CoreContext, channel: Channel | undefined, browse: boolean): TemplateResult {
  const { title, glyph } = contextMeta(c);
  const count = c.sessionCount === 1 ? "1 conversation" : `${c.sessionCount} conversations`;
  const meta =
    browse && !c.sessionCount
      ? "No conversations yet"
      : [count, c.lastActivityAt ? `active ${relTime(c.lastActivityAt)}` : ""].filter(Boolean).join(" · ");
  const browsed = channel !== undefined && browsedScope() === c.scopeId;
  const bots = channel?.bots ?? [];
  const lock = c.isPrivate
    ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 12)}</span>`
    : nothing;
  const people = channel ? channelOthers(channel) : (c.groupMembers ?? []);
  return html`
    <button
      class="context-row ${browse ? "browse-row" : ""} ${browsed ? "browsed" : ""}"
      type="button"
      aria-pressed=${channel ? String(browsed) : nothing}
      @click=${() => {
        if (!channel) return selectContext(c.scopeId);
        browseChannel(browsed ? null : c.scopeId);
      }}
    >
      <span class="context-glyph">${icon(glyph, browse ? 17 : 15)}</span>
      ${
        browse
          ? html`<span class="browse-row-text"
              ><span class="browse-row-name"
                ><span class="context-row-title" dir="auto">${channel ? channelTitle(channel) : title}</span
                >${lock}</span
              ><span class="browse-row-sub" dir="auto">${meta}</span></span
            >`
          : html`<span class="context-row-title" dir="auto">${title}</span>${lock}`
      }
      ${
        bots.length
          ? html`<span
              class="context-row-bots"
              role="img"
              aria-label=${`Bots: ${bots.map((b) => b.bot.name).join(", ")}`}
              >${bots.map((entry) => channelBotAvatar(entry, 22))}</span
            >`
          : nothing
      }
      ${c.kind === "group" ? groupAvatarStackTpl(people, "context-row-avatars") : nothing}
      ${browse ? nothing : html`<span class="context-row-meta">${meta}</span>`}
    </button>
  `;
}

function detailTpl(c: CoreContext): TemplateResult {
  const { title, sub, glyph } = contextMeta(c);
  const sessions = sessionsIn(c.scopeId);
  const liveById = new Map(sessionsState.list.map((s) => [s.id, s]));
  const pinned = (contextsState.pinsScope === c.scopeId ? contextsState.pins : []).map((s) => liveById.get(s.id) ?? s);
  const pinnedIds = new Set(pinned.map((s) => s.id));
  const unpinned = sessions.filter((s) => !pinnedIds.has(s.id));
  const completelyEmpty = pinned.length === 0 && sessions.length === 0 && scopeResourcesEmpty(c.scopeId);
  return html`
    <div class="context-detail">
      <button class="context-back" type="button" @click=${() => selectContext(null)}>
        ${icon(ArrowLeft, 15)}<span>${botRailLayout() ? "Browse" : "Contexts"}</span>
      </button>
      <div class="context-detail-head">
        <span class="context-glyph large">${icon(glyph, 22)}</span>
        <div class="context-detail-titles">
          <h1 class="pane-title">
            ${title}
            ${c.isPrivate ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 14)}</span>` : nothing}
          </h1>
          <div class="context-sub">
            ${`${sub} The agent's files and memory here are separate from your other contexts.`}
          </div>
        </div>
        <div class="context-detail-actions">
          ${
            pinned.length
              ? html`<button
                    class="btn primary context-new-chat"
                    type="button"
                    @click=${() => void openFromContext(pinned[0]!)}
                  >
                    ${icon(MessageSquare, 15)}<span>Chat</span>
                  </button>
                  <button class="btn context-new-chat" type="button" @click=${() => startChatIn(c)}>
                    ${icon(Plus, 15)}<span>New chat</span>
                  </button>`
              : html`<button class="btn primary context-new-chat" type="button" @click=${() => startChatIn(c)}>
                  ${icon(Plus, 15)}<span>New chat</span>
                </button>`
          }
        </div>
      </div>
      ${contextsNotice ? html`<div class="status" role="alert">${contextsNotice}</div>` : nothing}
      <div class="context-workspace has-settings">
        <div class="context-workspace-main">
          ${
            completelyEmpty
              ? html`
                  <section class="context-panel context-project-empty">
                    <span class="context-glyph large" aria-hidden="true">${icon(glyph, 22)}</span>
                    <h2>This context is ready for work</h2>
                    <p>
                      Start a conversation with New chat. Files, automations, and other work created there will stay
                      scoped to this context.
                    </p>
                  </section>
                `
              : html`
                  ${
                    pinned.length
                      ? html`<section
                          class="context-panel context-conversations"
                          aria-labelledby="context-pinned-title"
                        >
                          <div class="context-panel-heading">
                            <h2 class="context-panel-title" id="context-pinned-title">Pinned</h2>
                            <span class="context-panel-count">${pinned.length}</span>
                          </div>
                          <div class="context-session-list">
                            ${pinned.map((s) => contextSessionRow(s, c.scopeId, true))}
                          </div>
                        </section>`
                      : nothing
                  }
                  ${
                    unpinned.length || !pinned.length
                      ? html`<section
                          class="context-panel context-conversations"
                          aria-labelledby="context-conversations-title"
                        >
                          <div class="context-panel-heading">
                            <h2 class="context-panel-title" id="context-conversations-title">Conversations</h2>
                            ${unpinned.length ? html`<span class="context-panel-count">${unpinned.length}</span>` : nothing}
                          </div>
                          ${
                            unpinned.length
                              ? html`<div class="context-session-list">
                                  ${unpinned.map((s) => contextSessionRow(s, c.scopeId, false))}
                                </div>`
                              : html`<div class="context-inline-empty">No conversations yet.</div>`
                          }
                        </section>`
                      : nothing
                  }
                  ${resourceSections(c.scopeId)}
                `
          }
        </div>
        <aside class="context-settings" aria-label="Context settings">
          ${contextModelSection(c.scopeId)} ${channelHeaderSection(c.scopeId)} ${ambientPolicySection(c.scopeId)}
        </aside>
      </div>
    </div>
  `;
}

function scopeResourcesEmpty(scopeId: string): boolean {
  const r = contextsState.resourcesScope === scopeId ? contextsState.resources : null;
  return Boolean(
    r &&
    r.files.length === 0 &&
    r.webhooks.length === 0 &&
    r.crons.length === 0 &&
    r.apps.length === 0 &&
    r.skills.length === 0,
  );
}

function resourceSections(scopeId: string): TemplateResult | typeof nothing {
  if (contextsState.resourcesScope !== scopeId) return html``;
  if (contextsState.resourcesNotice) return html`<div class="status">${contextsState.resourcesNotice}</div>`;
  const r = contextsState.resources;
  if (!r) {
    return contextsState.resourcesLoading
      ? html`<div class="empty compact">Loading this context's files, webhooks, crons, apps and skills…</div>`
      : html``;
  }
  if (
    r.files.length === 0 &&
    r.webhooks.length === 0 &&
    r.crons.length === 0 &&
    r.apps.length === 0 &&
    r.skills.length === 0
  ) {
    return nothing;
  }
  const manage = r.manageable;
  return html`
    ${r.files.length ? resourceGroup("Files", r.files.map(fileRow)) : nothing}
    ${
      r.skills.length
        ? resourceGroup(
            "Skills",
            r.skills.map((s) => skillRow(s, manage)),
          )
        : nothing
    }
    ${
      r.crons.length
        ? resourceGroup(
            "Crons",
            r.crons.map((c) => cronRow(c, manage)),
          )
        : nothing
    }
    ${r.webhooks.length ? resourceGroup("Webhooks", r.webhooks.map(webhookRow)) : nothing}
    ${r.apps.length ? resourceGroup("Apps", r.apps.map(appRow)) : nothing}
  `;
}

const resourceBusy = new Set<string>();

async function manageCron(id: string, action: "enable" | "disable" | "delete"): Promise<void> {
  const key = `cron:${id}`;
  if (resourceBusy.has(key)) return;
  if (action === "delete" && !confirm("Delete this cron? This can't be undone.")) return;
  resourceBusy.add(key);
  drawContexts();
  try {
    if (action === "delete") await api(`/api/crons/${encodeURIComponent(id)}`, { method: "DELETE" });
    else await api(`/api/crons/${encodeURIComponent(id)}/${action}`, { method: "POST" });
    const scope = contextsState.resourcesScope;
    if (scope) await loadScopeResources(scope);
  } catch (e) {
    contextsState.resourcesNotice = errMessage(e, "Couldn't update that cron.");
  } finally {
    resourceBusy.delete(key);
    drawContexts();
  }
}

async function deleteScopeSkill(id: string): Promise<void> {
  const key = `skill:${id}`;
  if (resourceBusy.has(key)) return;
  if (!confirm("Delete this skill? This can't be undone.")) return;
  resourceBusy.add(key);
  drawContexts();
  try {
    await api(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
    const scope = contextsState.resourcesScope;
    if (scope) await loadScopeResources(scope);
  } catch (e) {
    contextsState.resourcesNotice = errMessage(e, "Couldn't delete that skill.");
  } finally {
    resourceBusy.delete(key);
    drawContexts();
  }
}

function resourceGroup(label: string, rows: TemplateResult[]): TemplateResult {
  const view = label.toLowerCase();
  const scope = contextsState.resourcesScope;
  const supportsScopeLink = view === "files" || view === "apps";
  const href = `${UI_BASE}/${encodeURIComponent(view)}${scope && supportsScopeLink ? `?scope=${encodeURIComponent(scope)}` : ""}`;
  return html`
    <section class="context-panel context-resource-group">
      <div class="context-panel-heading context-resource-heading">
        <h2 class="context-panel-title">${label}</h2>
        <a href=${href}>View all</a>
      </div>
      <div class="context-session-list">${rows}</div>
    </section>
  `;
}

function fileRow(f: ScopeFile): TemplateResult {
  return html`
    <div class="context-session-row context-resource-row">
      <span class="context-session-title" dir="auto">${f.name}</span>
      <span class="context-session-meta">
        <span>${formatBytes(f.sizeBytes)}</span>
        <span>${relTime(f.createdAt)}</span>
        ${
          f.openable
            ? html`<a
                class="context-resource-link"
                href=${fileContentUrl(f.id, f.name)}
                @click=${(event: MouseEvent) => previewFile(event, f.name, fileContentUrl(f.id, f.name), f.mimetype)}
                target="_blank"
                rel="noreferrer"
                >Open</a
              >`
            : nothing
        }
      </span>
    </div>
  `;
}

function webhookRow(w: WebhookView): TemplateResult {
  let lastRun = "never fired";
  if (w.lastError) lastRun = "error";
  else if (w.lastFiredAt) lastRun = relTime(w.lastFiredAt);
  return html`
    <div class="context-session-row context-resource-row">
      <span class="context-session-title">${actionSnippet(w.action)}</span>
      <span class="context-session-meta">
        <span class="badge">${w.verification.scheme}</span>
        <span class="badge">${w.enabled ? "enabled" : "disabled"}</span>
        <span>${lastRun}</span>
      </span>
    </div>
  `;
}

function cronRow(c: CronView, manage = false): TemplateResult {
  let status = "disabled";
  if (c.archived) status = "archived";
  else if (c.enabled) status = "enabled";
  const busy = resourceBusy.has(`cron:${c.id}`);
  return html`
    <div class="context-session-row context-resource-row">
      <span class="context-session-title" dir="auto">${c.title ?? actionSnippet(c.message ?? c.action ?? "")}</span>
      <span class="context-session-meta">
        <span class="badge">${cronScheduleSummary(c)}</span>
        <span class="badge">${status}</span>
        <span ${tip(cronRunSummaryTitle(c))}>${cronRunSummary(c)}</span>
        ${
          manage && !c.archived
            ? html`
                <button
                  class="context-resource-action"
                  type="button"
                  ?disabled=${busy}
                  @click=${() => void manageCron(c.id, c.enabled ? "disable" : "enable")}
                >
                  ${c.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  class="context-resource-action danger"
                  type="button"
                  ?disabled=${busy}
                  @click=${() => void manageCron(c.id, "delete")}
                >
                  Delete
                </button>
              `
            : nothing
        }
      </span>
    </div>
  `;
}

function skillRow(s: ScopeSkill, manage = false): TemplateResult {
  const busy = resourceBusy.has(`skill:${s.id}`);
  return html`
    <div class="context-session-row context-resource-row">
      <span class="context-session-title" dir="auto">${s.name}</span>
      <span class="context-session-meta">
        ${s.description ? html`<span class="context-resource-desc">${s.description}</span>` : nothing}
        <span class="badge">${s.status}</span>
        ${
          manage
            ? html`<button
                class="context-resource-action danger"
                type="button"
                ?disabled=${busy}
                @click=${() => void deleteScopeSkill(s.id)}
              >
                Delete
              </button>`
            : nothing
        }
      </span>
    </div>
  `;
}

function appRow(d: ScopeApp): TemplateResult {
  return html`
    <div class="context-session-row context-resource-row">
      <span class="context-session-title" dir="auto">${d.name}</span>
      <span class="context-session-meta">
        <span class="badge">v${d.currentVersion}</span>
        <span class="badge">${d.status}</span>
        <span class="badge">${d.permission === "write" ? "manage" : "read"}</span>
      </span>
    </div>
  `;
}

export function openContextDetail(scopeId: string): void {
  switchView("contexts");
  selectContext(scopeId);
}

export async function fetchScopeResources(scopeId: string): Promise<ScopeResourcesView> {
  const r = await api<ScopeResourcesView>(`/api/scope-resources?scope=${encodeURIComponent(scopeId)}`);
  return {
    bots: r.bots ?? [],
    files: r.files ?? [],
    webhooks: r.webhooks ?? [],
    crons: r.crons ?? [],
    apps: r.apps ?? [],
    skills: r.skills ?? [],
    manageable: r.manageable === true,
  };
}

async function loadScopeResources(scopeId: string): Promise<void> {
  contextsState.resources = null;
  contextsState.resourcesScope = scopeId;
  contextsState.resourcesLoading = true;
  contextsState.resourcesNotice = "";
  drawContexts();
  const seq = appState.viewRenderSeq;
  const stale = () =>
    seq !== appState.viewRenderSeq || appState.currentView !== "contexts" || contextsState.selected !== scopeId;
  try {
    const resources = await fetchScopeResources(scopeId);
    if (stale()) return;
    contextsState.resources = resources;
  } catch (e) {
    if (stale()) return;
    contextsState.resourcesNotice = errMessage(e, "Failed to load this context's resources.");
  } finally {
    if (!stale()) {
      contextsState.resourcesLoading = false;
      drawContexts();
    }
  }
}

async function loadScopePins(scopeId: string): Promise<void> {
  contextsState.pins = [];
  contextsState.pinsScope = scopeId;
  contextsState.canPin = false;
  const seq = appState.viewRenderSeq;
  const stale = () =>
    seq !== appState.viewRenderSeq || appState.currentView !== "contexts" || contextsState.selected !== scopeId;
  try {
    const view = await fetchScopePins(scopeId);
    if (stale()) return;
    contextsState.pins = view.sessions ?? [];
    contextsState.canPin = view.canPin === true;
  } catch (e) {
    if (stale()) return;
    contextsNotice = errMessage(e, "Failed to load pinned conversations.");
  } finally {
    if (!stale()) drawContexts();
  }
}

async function toggleScopePin(scopeId: string, sessionId: string, pinned: boolean): Promise<void> {
  if (contextsState.pinsBusyId) return;
  contextsState.pinsBusyId = sessionId;
  contextsNotice = "";
  drawContexts();
  try {
    const view = await setScopePin(scopeId, sessionId, pinned);
    if (contextsState.selected === scopeId) {
      contextsState.pins = view.sessions ?? [];
      contextsState.canPin = view.canPin === true;
    }
    if (scopeId === personalScopeId()) void refreshSessions({ silent: true });
  } catch (e) {
    contextsNotice = errMessage(e, pinned ? "Couldn't unpin that conversation." : "Couldn't pin that conversation.");
  } finally {
    contextsState.pinsBusyId = null;
    drawContexts();
  }
}

function contextSessionRow(s: CoreSession, scopeId: string, pinned: boolean): TemplateResult {
  const readOnly = !s.canContinue;
  const title = groupDmTitle(s);
  const rowBtn = html`
    <button class="context-session-row" type="button" @click=${() => void openFromContext(s)}>
      <span class="context-session-title" dir="auto">${title}</span>
      <span class="context-session-meta">
        ${surfaceOf(s) === "chat" ? chatSurfaceMark(s, 13, "surface surface-mark") : html`<span class="badge">${surfaceOf(s)}</span>`}
        ${readOnly ? html`<span class="ro-lock" ${tip("Read-only. Replies happen on the original surface")}>${icon(Lock, 12)}</span>` : nothing}
        <span>${relTime(activityOf(s))}</span>
      </span>
    </button>
  `;
  if (!contextsState.canPin || contextsState.pinsScope !== scopeId) return rowBtn;
  return html`
    <div class="context-session-item${pinned ? " pinned" : ""}">
      ${rowBtn}
      ${pinToggleButton({
        pinned,
        busy: contextsState.pinsBusyId === s.id,
        ariaLabel: pinned ? `Unpin ${title}` : `Pin ${title}`,
        tooltip: pinned ? "Unpin" : "Pin",
        onClick: () => void toggleScopePin(scopeId, s.id, pinned),
      })}
    </div>
  `;
}

function selectContext(scopeId: string | null): void {
  contextsState.selected = scopeId;
  contextsState.resources = null;
  contextsState.resourcesScope = null;
  contextsState.resourcesNotice = "";
  contextsState.resourcesLoading = false;
  contextsState.pins = [];
  contextsState.pinsScope = null;
  contextsState.canPin = false;
  contextsState.pinsBusyId = null;
  contextsNotice = "";
  resetAmbientPolicy();
  resetContextModel();
  resetChannelHeader();
  syncUrlFromState();
  drawContexts();
  if (scopeId) {
    void loadScopeSessions(scopeId).then(drawContexts).catch(swallowAs("web-ui: load context chats", undefined));
    void loadScopeResources(scopeId);
    void loadScopePins(scopeId);
    void loadAmbientPolicy(scopeId, drawContexts);
    void loadContextModel(scopeId, drawContexts);
    void loadChannelHeader(scopeId, drawContexts);
  }
}

function startChatIn(c: CoreContext): void {
  startNewChat(c.kind === "personal" ? null : c.scopeId, c.name);
}

async function openFromContext(s: CoreSession): Promise<void> {
  await openSession(s);
}
