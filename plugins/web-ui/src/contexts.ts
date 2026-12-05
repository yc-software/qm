import "./projects.css";
import { html, render, type TemplateResult } from "lit";
import { Boxes, Folder, Hash, User, Users, type IconNode } from "lucide";
import {
  api,
  isSharedScopeId,
  sharedContextLabel,
  type CoreContext,
  type CoreProject,
  type CoreSession,
  type ProjectIcon,
} from "./core-bridge";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import { menuSelect } from "./ui";
import { icon } from "./icons";
import { appState, renderSidebarTop, replacePanePreservingFocus, switchView, syncUrlFromState } from "./shell";
import { loadScopeSessions, refreshSessions, sessionsState } from "./sessions";
import { activityOf, sidebarSessions } from "./session-list";
import type { WebhookView } from "./webhooks";
import type { CronView } from "./crons";
import { loadAmbientPolicy, resetAmbientPolicy } from "./ambient-policy";
import { loadContextModel, resetContextModel } from "./context-model";
import { loadChannelHeader, resetChannelHeader } from "./channel-header";
import { tip } from "./tooltip";
import { scopeName } from "./scope-labels";
import { onCustomEmojiLoaded } from "./project-icon";
import { projectIndexTpl, resetProjectIndex, setIndexMorph } from "./project-index";
import { projectRoomTpl, resetProjectRoom } from "./project-room";
import { resetProjectSetup } from "./project-setup";

export interface ScopeFile {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
  createdAt: number;
  openable: boolean;
}
export interface ScopeApp {
  id: string;
  name: string;
  status: string;
  permission: "read" | "write";
  currentVersion: number;
}
export interface ScopeSkill {
  id: string;
  name: string;
  description: string;
  status: string;
}
export interface ScopeResourcesView {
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
  loading: false,
  notice: "",
  selected: null as string | null,
  resources: null as ScopeResourcesView | null,
  resourcesScope: null as string | null,
  resourcesLoading: false,
  resourcesNotice: "",
};

let contextsFetchSeq = 0;
let paneHost: HTMLElement | null = null;
let morphPending = false;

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
  renderSidebarTop();
  return contextsState.list;
}

export function resetContextsState(): void {
  contextsState.list = [];
  contextsState.loaded = false;
  contextsState.loadedAt = 0;
  contextsState.loading = false;
  contextsState.notice = "";
  contextsState.selected = null;
  clearResources();
  contextsFetchSeq++;
  resetProjectIndex();
  resetProjectRoom();
  resetProjectSetup();
}

function clearResources(): void {
  contextsState.resources = null;
  contextsState.resourcesScope = null;
  contextsState.resourcesLoading = false;
  contextsState.resourcesNotice = "";
}

export async function renderContexts(): Promise<void> {
  if (appState.currentView !== "contexts") return;
  const seq = appState.viewRenderSeq;
  contextsState.notice = "";
  contextsState.loading = true;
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
    contextsState.notice = errMessage(e, "Failed to load projects.");
  }
  contextsState.loading = false;
  const selected = contextsState.selected;
  if (selected && contextsState.list.some((c) => c.scopeId === selected)) {
    if (contextsState.resourcesScope !== selected) loadRoom(selected);
    else void loadContextModel(selected, drawContexts);
  }
  drawContexts();
}

function loadRoom(scopeId: string): void {
  void loadScopeResources(scopeId);
  void loadAmbientPolicy(scopeId, drawContexts);
  void loadChannelHeader(scopeId, drawContexts);
  void loadContextModel(scopeId, drawContexts);
}

export function contextMeta(c: CoreContext): { title: string; glyph: IconNode } {
  if (c.project) return { title: c.project.name, glyph: Folder };
  if (c.kind === "personal") return { title: "Personal", glyph: User };
  if (c.kind === "group") return { title: sharedContextLabel(c.scopeId, c.name) ?? "Group DM", glyph: Users };
  return { title: sharedContextLabel(c.scopeId, c.name) ?? "Channel", glyph: Hash };
}

export async function ensureContexts(force = false): Promise<CoreContext[]> {
  if (contextsState.loaded && !force) return contextsState.list;
  try {
    await fetchContexts();
  } catch {
    void 0;
  }
  return contextsState.list;
}

export function personalScopeId(): string | null {
  return contextsState.list.find((c) => c.kind === "personal")?.scopeId ?? null;
}

export function resolveProjectScope(contexts: readonly CoreContext[], slug: string): string | null {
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
  if (c) return contextMeta(c);
  const shared = sharedContextLabel(scopeId, fallbackName ?? scopeName(scopeId));
  if (shared) return { title: shared, glyph: scopeId?.startsWith("group:") ? Users : Hash };
  if (scopeId?.startsWith("personal:") && scopeId !== personalScopeId())
    return { title: "Shared personal space", glyph: User };
  return { title: fallbackName?.trim() || "Personal", glyph: User };
}

export function scopeTitle(scopeId: string | null, fallbackName?: string | null): string {
  return metaForScope(scopeId, fallbackName).title;
}

export function scopeGlyph(scopeId: string | null, fallbackName?: string | null): IconNode {
  return metaForScope(scopeId, fallbackName).glyph;
}

export function bareName(title: string): string {
  return title.startsWith("#") ? title.slice(1) : title;
}

export function scopeChip(scopeId: string | null, fallbackName?: string | null): TemplateResult {
  const { title, glyph } = metaForScope(scopeId, fallbackName);
  return html`<span class="scope-chip" ${tip(`In ${title}`)}
    >${icon(glyph, 12)}<span dir="auto">${bareName(title)}</span></span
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

export function sessionsIn(scopeId: string): CoreSession[] {
  return sidebarSessions(sessionsState.list)
    .filter((s) => s.scopeId === scopeId && !s.archived)
    .sort((a, b) => activityOf(b) - activityOf(a));
}

export function projectPeople(context: CoreContext): string[] {
  if (!context.project) return [];
  return [...new Set([context.project.ownerId, ...context.project.memberIds].filter(Boolean))];
}

export function isProjectOwner(context: CoreContext): boolean {
  return context.project?.ownerId === appState.me?.user;
}

export function drawContexts(): void {
  if (morphPending || appState.currentView !== "contexts" || !appState.mainEl) return;
  if (!paneHost || paneHost.parentElement !== appState.mainEl) {
    paneHost = document.createElement("div");
    paneHost.className = "pane contexts-pane";
    replacePanePreservingFocus(paneHost);
  }
  const selected = contextsState.selected
    ? contextsState.list.find((c) => c.scopeId === contextsState.selected)
    : undefined;
  render(selected ? projectRoomTpl(selected) : projectIndexTpl(), paneHost);
}

function morph(update: () => void): void {
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return update();
  morphPending = true;
  const root = document.documentElement;
  root.classList.add("project-morph");
  const transition = document.startViewTransition(() => {
    morphPending = false;
    update();
  });
  void transition.finished.finally(() => root.classList.remove("project-morph"));
}

function enterContext(scopeId: string | null): void {
  resetProjectSetup();
  resetProjectRoom();
  contextsState.selected = scopeId;
  clearResources();
  resetAmbientPolicy();
  resetContextModel();
  resetChannelHeader();
}

function loadContext(scopeId: string): void {
  void loadScopeSessions(scopeId).then(drawContexts).catch(swallowAs("web-ui: load context chats", undefined));
  loadRoom(scopeId);
}

export function selectContext(scopeId: string | null, historyMode: "push" | "replace" = "push"): void {
  const from = contextsState.selected;
  const showing = Boolean(paneHost?.isConnected);
  if (scopeId && !from && showing) {
    setIndexMorph(scopeId);
    drawContexts();
  } else if (from) setIndexMorph(from);
  enterContext(scopeId);
  syncUrlFromState(undefined, historyMode);
  const show = (): void => {
    drawContexts();
    if (paneHost) paneHost.scrollTop = 0;
  };
  if (showing) morph(show);
  else show();
  if (scopeId) loadContext(scopeId);
}

export function openProjectDetail(scopeId: string): void {
  if (appState.currentView === "contexts") return selectContext(scopeId);
  enterContext(scopeId);
  switchView("contexts");
  loadContext(scopeId);
}

export function routeContextsHistory(item: string | null): void {
  const scope =
    new URLSearchParams(location.search).get("scope") ?? (item ? resolveProjectScope(contextsState.list, item) : null);
  if (scope === contextsState.selected) return;
  if (appState.currentView === "contexts") selectContext(scope, "replace");
  else enterContext(scope);
}

export async function reloadScopeResources(): Promise<void> {
  if (contextsState.resourcesScope) await loadScopeResources(contextsState.resourcesScope, true);
}

async function loadScopeResources(scopeId: string, keep = false): Promise<void> {
  if (!keep) contextsState.resources = null;
  contextsState.resourcesScope = scopeId;
  contextsState.resourcesLoading = true;
  contextsState.resourcesNotice = "";
  drawContexts();
  const seq = appState.viewRenderSeq;
  const stale = () =>
    seq !== appState.viewRenderSeq || appState.currentView !== "contexts" || contextsState.selected !== scopeId;
  try {
    const r = await api<ScopeResourcesView>(`/api/scope-resources?scope=${encodeURIComponent(scopeId)}`);
    if (stale()) return;
    contextsState.resources = {
      files: r.files ?? [],
      webhooks: r.webhooks ?? [],
      crons: r.crons ?? [],
      apps: r.apps ?? [],
      skills: r.skills ?? [],
      manageable: r.manageable === true,
    };
  } catch (e) {
    if (stale()) return;
    contextsState.resourcesNotice = errMessage(e, "Failed to load what's in this project.");
  } finally {
    if (!stale()) {
      contextsState.resourcesLoading = false;
      drawContexts();
    }
  }
}

export function projectFromResponse(response: unknown): CoreProject {
  const project = (response as { project?: CoreProject } | null)?.project;
  if (
    !project ||
    !project.id ||
    !project.name ||
    !project.ownerId ||
    !project.scopeId?.trim() ||
    !Array.isArray(project.memberIds) ||
    !Array.isArray(project.members) ||
    project.members.some((member) => !member?.principalId || !member.displayName)
  )
    throw new Error("Core returned an invalid project");
  return project;
}

export function upsertProject(project: CoreProject): CoreContext {
  const loaded = contextsState.loaded;
  contextsFetchSeq++;
  const scopeId = project.scopeId;
  const current = contextsState.list.find((context) => context.scopeId === scopeId);
  const next: CoreContext = {
    ...current,
    scopeId,
    kind: "group",
    name: project.name,
    sessionCount: current?.sessionCount ?? 0,
    lastActivityAt: current?.lastActivityAt ?? null,
    project,
  };
  contextsState.list = [next, ...contextsState.list.filter((context) => context.scopeId !== scopeId)];
  contextsState.loaded = loaded;
  if (loaded) contextsState.loadedAt = Date.now();
  renderSidebarTop();
  return next;
}

export async function createProject(name: string, projectIcon: ProjectIcon): Promise<CoreContext> {
  const created = projectFromResponse(await api("/api/projects", { method: "POST", body: JSON.stringify({ name }) }));
  const loaded = contextsState.loaded;
  upsertProject(created);
  if (!loaded) await fetchContexts().catch(() => contextsState.list);
  const withIcon = await patchProject(created, { icon: projectIcon }).catch(() => created);
  return upsertProject(withIcon);
}

async function patchProject(
  project: CoreProject,
  patch: { name?: string; icon?: ProjectIcon | null },
): Promise<CoreProject> {
  const updated = projectFromResponse(
    await api(`/api/projects/${encodeURIComponent(project.id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  );
  upsertProject(updated);
  if (appState.currentView === "contexts") drawContexts();
  return updated;
}

export async function renameProject(project: CoreProject, name: string): Promise<boolean> {
  return patchProject(project, { name }).then(
    () => true,
    () => false,
  );
}

export async function setProjectIcon(project: CoreProject, value: ProjectIcon | null): Promise<string | null> {
  return patchProject(project, { icon: value }).then(
    () => null,
    (e: unknown) => errMessage(e, "Couldn't change the project icon."),
  );
}

onCustomEmojiLoaded(() => {
  if (appState.currentView === "contexts") drawContexts();
});
