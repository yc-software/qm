import { openSessionShare } from "./session-share";
import { preserveTranscriptScroll } from "./transcript-viewport";
import { swallow, swallowAs } from "../../chassis/src/errors.ts";
import { html, nothing, render, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { Archive, ArrowUpLeft, ChevronDown, Columns2, Eraser, Link, Maximize2, Rows2, Shrink, X } from "lucide";
import {
  createDockview,
  type DockviewApi,
  type DockviewWillDropEvent,
  type GroupPanelPartInitParameters,
  type IContentRenderer,
  type IDockviewGroupPanel,
  type IDockviewPanel,
  type IGroupHeaderProps,
  type IHeaderActionsRenderer,
  type DockviewIDisposable,
  type ITabRenderer,
  type SerializedDockview,
  type TabPartInitParameters,
} from "dockview-core";
import {
  dropAddsTile,
  edgeToDirection,
  layoutNeedsSessionList,
  MAX_PANES,
  MAX_TILES,
  paneNeedsSessionList,
  serializedTileCount,
  splitTheme,
  v1PaneSeeds,
  type DropEdge,
  type PaneSeed,
  type SplitEdge,
} from "./split-layout";
import { SplitDropPreview } from "./split-drop-preview";
import { paneKindEntry } from "./pane-kinds";
import { focusComposerOnPaneClick, focusPaneComposer, preservingFocus } from "./pane-focus";
import { tip } from "./tooltip";
import { personaName, sessionPersonaChip } from "./personas";
import { botDetailsShown, botHeaderTpl, isMainChat, sessionBot, type RailBot } from "./bot-details";
import { BotChip } from "./bot-header";
import { channelHeadKey, channelHeadTpl, threadHeadKey, threadHeadTpl } from "./shared-header";
import { notePosted, timelineChannel, timelineKey } from "./channel-timeline";
import { channelOf, type Channel } from "./channels";
import { messageText } from "./core-bridge";
import { fireAndForgetMark } from "./fire-and-forget";
import { icon } from "./icons";
import { contextScope, contextsState, scopeCrumb } from "./contexts";
import type { DensityTier } from "./density";
import { appState, botRailLayout } from "./shell-state";
import { renderSidebarTop, switchView, syncDocumentTitle, syncUrlFromState } from "./shell";
import { beginNavigation, endNavigation } from "./url-history";
import {
  createConversation,
  disposeConversation,
  ensureDeliveryStream,
  mainConversation,
  paneDensity,
} from "./conversations";
import type { Conversation } from "./conv-types";
import {
  openSession,
  openSessionInto,
  refreshSessions,
  sessionsReady,
  renderList,
  sessionsState,
  sessionTitle,
  archiveSessionById,
  clearMainChatById,
  workingMark,
  backgroundIcons,
} from "./sessions";
import { conversationBackground, type RowIndicators } from "./session-list";
import { onPaneHeaderExtrasChange, paneHeaderExtra, paneHeaderExtraKey } from "./pane-header-extras";
import { membersButtonTpl, onChatMembersChange } from "./members";
import {
  fetchTranscript,
  fetchUiState,
  putUiState,
  TAIL_TURNS,
  type CoreSession,
  type UiStateRecord,
} from "./core-bridge";
import { isCompactLayout, onPhoneChange } from "./viewport";

export const splitState = {
  active: false,
  focusedId: null as string | null,
};

const STORE_KEY = "web-ui:split-canvas:v1";
const REMOTE_STATE_KEY = "split-canvas";

interface PaneParams {
  sessionId?: string;
  threadRef?: string;
  scopeId?: string;
  besideOf?: string;
  timeline?: string;
  [kindParamsKey: string]: string | undefined;
}

interface PaneDrag {
  params: PaneParams;
  existing(): IDockviewPanel | null;
}

type PendingSeed = { kind: "v2"; layout: SerializedDockview } | { kind: "v1"; seeds: PaneSeed[] };

let canvasHost: HTMLElement | null = null;
let dockApi: DockviewApi | null = null;
let toastEl: HTMLElement | null = null;
let lastLayout: SerializedDockview | null = null;
let pendingSeed: PendingSeed | null = null;
const paneContents = new Map<string, PaneContent>();
const paneTabs = new Set<PaneTab>();
const groupActions = new Set<GroupActions>();
const stripDrops = new Set<StripDrop>();
let paneDrag: PaneDrag | null = null;
let dropPreview: SplitDropPreview | null = null;
let toastMsg = "";
let toastTimer: number | null = null;
let headerSignature = "";
let persistTimer: number | null = null;
let remoteTimer: number | null = null;
let remotePayload: { updatedAt: number } | null = null;
let persistedUpdatedAt = 0;

function uid(): string {
  return crypto.randomUUID().slice(0, 8);
}

let suspended = false;

function persist(): void {
  if (suspended) return;
  try {
    if (dockApi) lastLayout = dockApi.toJSON();
    persistedUpdatedAt = Date.now();
    const payload = { v: 2, active: splitState.active, layout: lastLayout, updatedAt: persistedUpdatedAt };
    localStorage.setItem(STORE_KEY, JSON.stringify(payload));
    pushRemoteSoon(payload);
  } catch (e) {
    swallow("web-ui: persist split layout", e);
  }
}

function pushRemoteSoon(payload: { updatedAt: number }): void {
  remotePayload = payload;
  if (remoteTimer !== null) window.clearTimeout(remoteTimer);
  remoteTimer = window.setTimeout(() => {
    remoteTimer = null;
    const p = remotePayload;
    remotePayload = null;
    if (p) void putUiState(REMOTE_STATE_KEY, p, p.updatedAt).catch(swallowAs("web-ui: sync split layout", undefined));
  }, 400);
}

function flushRemoteNow(): void {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
    persist();
  }
  if (remoteTimer !== null) {
    window.clearTimeout(remoteTimer);
    remoteTimer = null;
  }
  const p = remotePayload;
  if (!p) return;
  remotePayload = null;
  void putUiState(REMOTE_STATE_KEY, p, p.updatedAt, { keepalive: true }).catch(
    swallowAs("web-ui: flush split layout", undefined),
  );
}

window.addEventListener("pagehide", flushRemoteNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushRemoteNow();
});

function persistSoon(): void {
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    persist();
  }, 150);
}

function buildDock(): DockviewApi {
  const host = canvasHost!;
  const dockEl = document.createElement("div");
  dockEl.className = "split-dock";
  host.appendChild(dockEl);
  toastEl = document.createElement("div");
  toastEl.className = "split-toast-layer";
  host.appendChild(toastEl);
  const api = createDockview(dockEl, {
    theme: splitTheme,
    disableTabsOverflowList: true,
    createComponent: () => new PaneContent(),
    createTabComponent: () => new PaneTab(),
    createLeftHeaderActionComponent: () => new BotChip(paneLead),
    createRightHeaderActionComponent: () => new GroupActions(),
    createPrefixHeaderActionComponent: () => new StripDrop(),
    singleTabMode: "fullwidth",
    disableFloatingGroups: true,
  });
  const inner = dockEl.querySelector(":scope > .dv-dockview") as HTMLElement | null;
  let restoreScroll = () => {};
  api.onWillMutateLayout(() => {
    restoreScroll = preserveTranscriptScroll(host);
  });
  api.onDidMutateLayout(() => {
    restoreScroll();
    restoreScroll = () => {};
  });
  const box = (inner ?? dockEl).getBoundingClientRect();
  if (box.width > 0) api.layout(box.width, box.height, true);
  const holdTileCap = (e: DockviewWillDropEvent): void => {
    if (e.getData() === undefined) return;
    if (api.groups.length >= MAX_TILES && dropAddsTile(nativeDrop(api, e))) {
      e.preventDefault();
      canvasToast(`${MAX_TILES} tiles is the limit. Drop it on a tab strip instead`);
    }
  };
  api.onWillDrop(holdTileCap);
  api.onUnhandledDragOver((e) => {
    if (paneDrag && (e.target === "tab" || e.target === "header_space")) e.accept();
  });
  api.onDidDrop((e) => {
    const drag = paneDrag;
    endPaneDrag();
    const anchor = e.group?.activePanel ?? e.group?.panels[0];
    if (!anchor || !drag || focusExistingPane(drag.existing)) return;
    const at = e.panel ? e.group?.panels.indexOf(e.panel) : undefined;
    tabIntoPane(anchor.id, drag.params, at === -1 ? undefined : at);
  });
  const guarded = new WeakSet<IDockviewGroupPanel>();
  api.onDidLayoutChange(() => {
    const wasSingle = host.classList.contains("single-pane");
    host.classList.toggle("single-pane", pagePanes());
    const threaded = threadPane() !== null;
    if (host.classList.contains("thread-open") !== threaded) queueMicrotask(renderList);
    host.classList.toggle("thread-open", threaded);
    for (const panel of api.panels) panel.group.element.classList.toggle("thread-group", isThreadPane(panel));
    if (wasSingle !== host.classList.contains("single-pane")) {
      for (const actions of groupActions) actions.draw();
      for (const tab of paneTabs) tab.draw();
    }
    for (const group of api.groups) {
      if (guarded.has(group)) continue;
      guarded.add(group);
      group.model.onWillDrop(holdTileCap);
    }
    if (appState.currentView === "chats") syncUrlFromState();
    if (paneDrag) refreshPaneDrag();
    persistSoon();
  });
  api.onDidActivePanelChange((e) => {
    splitState.focusedId = e.panel?.id ?? null;
    renderSidebarTop();
    if (e.panel) focusPaneComposer(paneContents.get(e.panel.id)?.element);
  });
  api.onDidMaximizedGroupChange(() => {
    for (const a of groupActions) a.draw();
    persistSoon();
  });
  dockEl.addEventListener("pointerdown", (e) => {
    if (!(e.target instanceof Element) || !e.target.closest(".dv-sash")) return;
    host.classList.add("resizing");
    const up = (): void => {
      host.classList.remove("resizing");
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  return api;
}

function nativeDrop(api: DockviewApi, e: DockviewWillDropEvent): Parameters<typeof dropAddsTile>[0] {
  const from = e.getData();
  return {
    edge: e.position !== "center",
    wholeTile: from !== undefined && from.panelId === null && !from.tabGroupId,
    sourceTilePanes: from ? (api.getGroup(from.groupId)?.panels.length ?? 0) : 0,
  };
}

function disposeDock(): void {
  dropPreview?.dispose();
  dropPreview = null;
  dockApi?.dispose();
  dockApi = null;
  paneContents.clear();
  paneTabs.clear();
  groupActions.clear();
  BotChip.groups.clear();
  stripDrops.clear();
  toastEl = null;
}

function ensureCanvas(): boolean {
  if (!appState.mainEl) return false;
  if (canvasHost && dockApi) {
    if (canvasHost.parentElement !== appState.mainEl) appState.mainEl.replaceChildren(canvasHost);
    return true;
  }
  disposeDock();
  canvasHost = document.createElement("div");
  canvasHost.className = "split-canvas";
  canvasHost.style.setProperty("--split-gap", `${splitTheme.gap}px`);
  appState.mainEl.replaceChildren(canvasHost);
  mainConversation().state.host = null;
  dockApi = buildDock();
  const seed = pendingSeed;
  pendingSeed = null;
  try {
    if (lastLayout) dockApi.fromJSON(lastLayout);
    else if (seed?.kind === "v2") dockApi.fromJSON(seed.layout);
    else if (seed?.kind === "v1") seedFromV1(dockApi, seed.seeds);
  } catch (e) {
    swallow("web-ui: restore split layout", e);
    disposeDock();
    canvasHost.replaceChildren();
    lastLayout = null;
    dockApi = buildDock();
  }
  ensureDeliveryStream();
  splitState.focusedId = dockApi.activePanel?.id ?? dockApi.panels[0]?.id ?? null;
  syncDocumentTitle();
  headerSignature = computeHeaderSignature();
  return true;
}

function paneSeedTitle(params: PaneParams): string {
  const entry = paneKindEntry(params);
  if (entry) return entry.kind.title(entry.id);
  return params.sessionId ? "Conversation" : "New session";
}

function addPane(
  params: PaneParams,
  position?: {
    referencePanel: string;
    direction: "left" | "right" | "above" | "below" | "within";
    index?: number;
  },
): IDockviewPanel {
  return dockApi!.addPanel({
    id: uid(),
    component: "pane",
    tabComponent: "pane",
    title: paneSeedTitle(params),
    params: { ...params },
    ...(position ? { position } : {}),
  });
}

function seedFromV1(api: DockviewApi, seeds: PaneSeed[]): void {
  const placed: IDockviewPanel[] = [];
  for (const [i, seed] of seeds.entries()) {
    const params: PaneParams = {
      ...(seed.sessionId ? { sessionId: seed.sessionId } : {}),
      ...(seed.threadRef ? { threadRef: seed.threadRef } : {}),
    };
    let ref = placed[i - 2];
    if (i === 1) ref = placed[0];
    else if (seeds.length === 3) ref = placed[1];
    placed.push(
      addPane(params, i === 0 ? undefined : { referencePanel: ref!.id, direction: i === 1 ? "right" : "below" }),
    );
  }
  persist();
}

onPhoneChange((phone) => {
  if (phone) {
    if (!splitState.active) return;
    const focused = focusedPaneSession();
    if (dockApi) lastLayout = dockApi.toJSON();

    suspended = true;
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    splitState.active = false;
    splitState.focusedId = null;
    disposeDock();
    canvasHost = null;
    headerSignature = "";
    syncDocumentTitle();
    renderSidebarTop();
    if (appState.currentView !== "chats") return;
    if (focused) void openSession(focused, undefined, undefined, "replace");
    else mainConversation().newChat();
    return;
  }
  if (!suspended && splitState.active) return;
  suspended = false;
  loadPersistedSplit();

  if (!splitState.active || appState.currentView !== "chats") return;

  sessionsState.openingKey = null;
  mainConversation().teardown();
  mainConversation().composer.resetComposer();
  if (!mountRestoredCanvas()) {
    mainConversation().newChat();
    return;
  }
  syncUrlFromState();
  renderList();
});

export function exitSplitIfActive(): void {
  if (!splitState.active) return;
  if (dockApi) lastLayout = dockApi.toJSON();
  splitState.active = false;
  splitState.focusedId = null;
  syncDocumentTitle();
  persist();
  disposeDock();
  canvasHost = null;
  headerSignature = "";
  renderSidebarTop();
}

function adoptPersisted(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;

  if (isCompactLayout()) {
    if (typeof (raw as { updatedAt?: unknown }).updatedAt === "number")
      persistedUpdatedAt = (raw as { updatedAt: number }).updatedAt;
    pendingSeed = null;
    splitState.active = false;
    return;
  }
  const o = raw as { v?: unknown; active?: unknown; layout?: unknown; updatedAt?: unknown };
  if (o.v === 2) {
    if (typeof o.updatedAt === "number") persistedUpdatedAt = o.updatedAt;
    pendingSeed = null;
    splitState.active = false;
    if (o.active !== true || !o.layout || typeof o.layout !== "object") return;
    const panels = (o.layout as { panels?: object }).panels;
    const n = panels && typeof panels === "object" ? Object.keys(panels).length : 0;
    if (n < 1 || n > MAX_PANES || serializedTileCount(o.layout) > MAX_TILES) return;
    pendingSeed = { kind: "v2", layout: o.layout as SerializedDockview };
    splitState.active = true;
    return;
  }
  const seeds = v1PaneSeeds(raw);
  if (!seeds) return;
  pendingSeed = { kind: "v1", seeds };
  splitState.active = true;
}

export function loadPersistedSplit(): void {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
  } catch {
    return;
  }
  adoptPersisted(raw);
}

export function fetchRemoteSplit(timeoutMs = 2000): Promise<UiStateRecord | null> {
  return Promise.race([
    fetchUiState(REMOTE_STATE_KEY).catch(swallowAs("web-ui: fetch synced split layout", null)),
    new Promise<null>((resolve) => window.setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

export async function adoptRemoteSplit(pending: Promise<UiStateRecord | null>): Promise<void> {
  const rec = await pending;
  if (!rec || typeof rec !== "object") return;
  const at = typeof rec.updatedAt === "number" ? rec.updatedAt : 0;
  if (!rec.value || typeof rec.value !== "object" || at <= persistedUpdatedAt) return;
  adoptPersisted(rec.value);
  persistedUpdatedAt = at;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...rec.value, updatedAt: at }));
  } catch (e) {
    swallow("web-ui: cache synced split layout", e);
  }
}

export function restoredCanvasNeedsSessionList(): boolean {
  if (!pendingSeed) return false;
  if (pendingSeed.kind === "v1") return pendingSeed.seeds.some((seed) => paneNeedsSessionList(seed));
  return layoutNeedsSessionList(pendingSeed.layout);
}

export function mountRestoredCanvas(restoreOnly = false): boolean {
  if (isCompactLayout() || (restoreOnly && !splitState.active)) return false;
  splitState.active = true;
  if (!ensureCanvas() || !dockApi) return false;
  if (dockApi.panels.length === 0) addPane({});
  renderSidebarTop();
  renderList();
  return true;
}

function panelParams(panel: IDockviewPanel): PaneParams {
  return (panel.params ?? {}) as PaneParams;
}

function paneShowing(sessionId: string): IDockviewPanel | null {
  return dockApi?.panels.find((p) => panelParams(p).sessionId === sessionId) ?? null;
}

export function sessionInCanvas(sessionId: string): boolean {
  return splitState.active && paneShowing(sessionId) !== null;
}

export function closeSessionSurfaces(sessionId: string): boolean {
  if (!sessionId) return false;
  if (splitState.active && dockApi) {
    const showing = dockApi.panels.filter((p) => panelParams(p).sessionId === sessionId);
    if (showing.length) {
      closePanels(showing);
      return true;
    }
    return false;
  }
  const conv = mainConversation();
  if (conv.state.sessionId !== sessionId) return false;
  conv.newChat();
  return true;
}

const THREAD_WIDTH = 430;
const THREAD_MIN_WIDTH = 360;

function isThreadPane(panel: IDockviewPanel): boolean {
  return Boolean(panelParams(panel).besideOf);
}

function threadPane(): IDockviewPanel | null {
  return dockApi?.panels.find(isThreadPane) ?? null;
}

function timelinePane(scopeId?: string): IDockviewPanel | null {
  if (!dockApi || !botRailLayout()) return null;
  return (
    dockApi.panels.find((panel) => {
      const shown = panelParams(panel).timeline;
      return Boolean(shown) && (!scopeId || shown === scopeId);
    }) ?? null
  );
}

function pagePanes(): boolean {
  const count = dockApi?.panels.length ?? 0;
  return count === 1 || (count === 2 && botRailLayout() && threadPane() !== null);
}

function pagePanel(): IDockviewPanel | null {
  if (!dockApi || !pagePanes()) return null;
  return dockApi.panels.find((panel) => !isThreadPane(panel)) ?? null;
}

export function channelPageScope(): string | null {
  const page = botRailLayout() ? pagePanel() : null;
  return (page && panelParams(page).timeline) || null;
}

export function leaveChannelPage(): boolean {
  if (!channelPageScope()) return false;
  closeThreadPane();
  startNewChatInCanvas();
  sessionsState.openingKey = null;
  renderList();
  return true;
}

export function threadPaneSessionId(): string | null {
  const panel = threadPane();
  return panel ? (panelParams(panel).sessionId ?? null) : null;
}

export function channelThreadOpening(): boolean {
  if (!dockApi || !timelinePane()) return false;
  return dockApi.panels.some((panel) => isThreadPane(panel) && !panelParams(panel).sessionId);
}

export function timelinePaneScope(): string | null {
  const panel = timelinePane();
  return panel ? (panelParams(panel).timeline ?? null) : null;
}

let drawnTimeline = "";

export function redrawTimelinePane(): void {
  const panel = timelinePane();
  const conversation = panel && paneContents.get(panel.id)?.conversation;
  if (!panel || !conversation) {
    drawnTimeline = "";
    return;
  }
  const channel = timelineChannel(panelParams(panel).timeline);
  const thread = threadPaneSessionId() ?? "";
  const key = `${panel.id}|${thread}|${appState.me?.user ?? ""}|${channel ? timelineKey(channel) : ""}`;
  if (key === drawnTimeline) return;
  const opened = thread && !drawnTimeline.startsWith(`${panel.id}|${thread}|`);
  drawnTimeline = key;
  conversation.redraw();
  if (opened)
    requestAnimationFrame(() =>
      paneContents.get(panel.id)?.element.querySelector(".feed-post.active")?.scrollIntoView({ block: "nearest" }),
    );
}

function closeThreadPane(): void {
  const panel = threadPane();
  if (panel) closePanels([panel]);
}

function sizeThreadPane(panel: IDockviewPanel): void {
  panel.group.api.setConstraints({ minimumWidth: THREAD_MIN_WIDTH, maximumWidth: THREAD_WIDTH });
  panel.group.api.setSize({ width: THREAD_WIDTH });
}

export function openTimelineInCanvas(scopeId: string): boolean {
  if (!botRailLayout() || !mountRestoredCanvas() || !dockApi) return false;
  if (appState.currentView !== "chats") switchView("chats");
  if (!ensureCanvas() || !dockApi) return false;
  const showing = timelinePane(scopeId);
  if (showing) {
    closeThreadPane();
    activatePanel(showing);
  } else {
    const replaced = [...dockApi.panels];
    const fresh = addPane({ scopeId, timeline: scopeId });
    for (const panel of replaced) dockApi.removePanel(panel);
    fresh.api.setActive();
    persist();
  }
  sessionsState.openingKey = null;
  renderList();
  return true;
}

const postedPanes = new WeakSet<IDockviewPanel>();

function resetTimelinePane(panel: IDockviewPanel, sessionId: string): void {
  const { timeline } = panelParams(panel);
  if (!timeline || postedPanes.has(panel)) return;
  postedPanes.add(panel);
  const session = sessionsState.list.find((row) => row.id === sessionId);
  const first = paneContents
    .get(panel.id)
    ?.conversation?.state.agent?.state.messages.find((message) => message.role.startsWith("user"));
  if (session && first)
    notePosted(session, {
      text: messageText(first),
      at: (first as { timestamp?: number }).timestamp ?? Date.now(),
    });
  queueMicrotask(() => {
    if (!dockApi?.getPanel(panel.id)) return;
    const fresh = addPane({ scopeId: timeline, timeline }, { referencePanel: panel.id, direction: "within" });
    dockApi.removePanel(panel);
    fresh.api.setActive();
    persist();
    renderList();
  });
}

function besidePane(s: CoreSession): string | null {
  if (!dockApi || !botRailLayout() || s.type === "dm" || paneShowing(s.id)) return null;
  const timeline = timelinePane(s.scopeId);
  const host = timeline ?? (s.parentSessionId ? paneShowing(s.parentSessionId) : null);
  if (!host) return null;
  if (isThreadPane(host)) return host.id;
  const open = threadPane();
  if (open) return open.id;
  if (dockApi.panels.length >= MAX_PANES || dockApi.groups.length >= MAX_TILES) return null;
  const fresh = addPane(
    { scopeId: s.scopeId, besideOf: timeline ? s.scopeId : s.parentSessionId! },
    { referencePanel: host.id, direction: "right" },
  );
  sizeThreadPane(fresh);
  fresh.api.setActive();
  return fresh.id;
}

function leaveSessionPanes(s: CoreSession): void {
  if (!dockApi || paneShowing(s.id)) return;
  if (s.type !== "dm" && (timelinePane(s.scopeId) || (s.parentSessionId && paneShowing(s.parentSessionId)))) return;
  const beside = dockApi.panels.filter(isThreadPane);
  if (beside.length) closePanels(beside);
  const timeline = timelinePane();
  if (timeline) activatePanel(timeline);
}

export function splitInterceptsOpen(s: CoreSession): Conversation | null {
  if (!splitState.active || appState.currentView !== "chats") return null;
  if (s.type !== "dm" && !paneShowing(s.id) && !timelinePane(s.scopeId) && timelineChannel(s.scopeId))
    openTimelineInCanvas(s.scopeId);
  leaveSessionPanes(s);
  const focused = splitState.focusedId && dockApi?.getPanel(splitState.focusedId)?.id;
  const beside = besidePane(s);
  const besideOf = beside ? dockApi?.getPanel(beside)?.params?.besideOf : undefined;
  const target = beside ?? (focused || dockApi?.activePanel?.id) ?? dockApi?.panels[0]?.id ?? "";
  const panel = openTargetInPane(target, {
    ...sessionTarget(s.id, s.threadRef),
    params: { scopeId: s.scopeId, ...(besideOf ? { besideOf } : {}) },
  });
  renderList();
  return panel ? (paneContents.get(panel.id)?.conversation ?? null) : null;
}

export function openBackgroundInCanvas(s: CoreSession): boolean {
  if (!s.id || !mountRestoredCanvas() || !dockApi) return false;
  const showing = paneShowing(s.id);
  if (showing) {
    activatePanel(showing);
    paneContents.get(showing.id)?.conversation?.requestBackgroundPanel(s.id, s.threadRef);
    return true;
  }
  const target = splitState.focusedId ?? dockApi.activePanel?.id ?? dockApi.panels[0]?.id ?? "";
  openTargetInPane(target, {
    ...sessionTarget(s.id, s.threadRef),
    params: { sessionId: s.id, threadRef: s.threadRef },
  });
  const opened = paneShowing(s.id);
  if (opened) paneContents.get(opened.id)?.conversation?.requestBackgroundPanel(s.id, s.threadRef);
  renderList();
  return true;
}

function sessionTarget(sessionId: string, threadRef: string): Pick<PaneDrag, "params" | "existing"> {
  return {
    params: sessionId ? { sessionId, threadRef } : { threadRef },
    existing: () =>
      sessionId
        ? paneShowing(sessionId)
        : (dockApi?.panels.find((p) => panelParams(p).threadRef === threadRef) ?? null),
  };
}

function focusExistingPane(existing: () => IDockviewPanel | null, exceptPaneId?: string): boolean {
  const dup = existing();
  if (!dup) return false;
  if (dup.id !== exceptPaneId) {
    activatePanel(dup);
    canvasToast("Already open in a pane");
  }
  return true;
}

function openTargetInPane(paneId: string, target: Pick<PaneDrag, "params" | "existing">): IDockviewPanel | null {
  if (!dockApi) return null;
  const showing = target.existing();
  if (showing) {
    focusExistingPane(target.existing, paneId);
    return showing;
  }
  const panel = dockApi.getPanel(paneId);
  if (!panel) return null;
  const fresh = addPane(target.params, { referencePanel: panel.id, direction: "within" });
  dockApi.removePanel(panel);
  fresh.api.setActive();
  persist();
  return fresh;
}

function roomForAnotherPane(): boolean {
  if ((dockApi?.panels.length ?? 0) < MAX_PANES) return true;
  canvasToast(`${MAX_PANES} conversations is all one canvas holds. Close one first`);
  return false;
}

function splitPane(paneId: string, edge: SplitEdge, params: PaneParams): void {
  if (!dockApi || !roomForAnotherPane()) return;
  if (dockApi.groups.length >= MAX_TILES) {
    if (tabIntoPane(paneId, params)) canvasToast(`${MAX_TILES} tiles is the limit, so it opened as a tab`);
    return;
  }
  const fresh = addPane(params, { referencePanel: paneId, direction: edgeToDirection(edge) });
  fresh.api.setActive();
  persist();
}

function tabIntoPane(paneId: string, params: PaneParams, index?: number): boolean {
  if (!dockApi || !roomForAnotherPane()) return false;
  const fresh = addPane(params, {
    referencePanel: paneId,
    direction: "within",
    ...(index === undefined ? {} : { index }),
  });
  fresh.api.setActive();
  persist();
  return true;
}

export function startNewChatInCanvas(scopeId?: string, threadRef?: string): Conversation | null {
  if (!mountRestoredCanvas() || !dockApi) return null;
  if (appState.currentView !== "chats") switchView("chats");
  if (!ensureCanvas() || !dockApi) return null;
  const target = dockApi.activePanel ?? dockApi.panels[0];
  if (!target) return null;
  const replace = dockApi.panels.length === 1 || dockApi.panels.length >= MAX_PANES;
  const tile = !replace && dockApi.groups.length === 2;
  const { width, height } = target.group.element.getBoundingClientRect();
  const direction = width >= height ? "right" : "below";
  const fresh = addPane(
    { ...(scopeId ? { scopeId } : {}), ...(threadRef ? { threadRef } : {}) },
    { referencePanel: target.id, direction: tile ? direction : "within" },
  );
  if (replace) dockApi.removePanel(target);
  fresh.api.setActive();
  persist();
  return paneContents.get(fresh.id)?.conversation ?? null;
}

function closePanels(panels: IDockviewPanel[]): void {
  if (!dockApi) return;
  for (const p of panels) {
    dockApi.removePanel(p);
  }
  reconcileAfterClose();
}

function reconcileAfterClose(): void {
  if (!dockApi) return;
  if (dockApi.panels.length === 0) addPane({});
  persist();
}

function activatePanel(panel: IDockviewPanel): void {
  if (panel.group.activePanel === panel) panel.group.api.setActive();
  else panel.api.setActive();
}

function focusPane(paneId: string): void {
  const panel = dockApi?.getPanel(paneId);
  if (!panel || panel.api.isActive) return;
  preservingFocus(document, () => activatePanel(panel));
}

export function canvasToast(msg: string): void {
  toastMsg = msg;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    toastMsg = "";
    drawToast();
  }, 2500);
  drawToast();
}

function floatingToastLayer(): HTMLElement {
  let layer = document.querySelector<HTMLElement>(".split-toast-layer.floating");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "split-toast-layer floating";
    document.body.appendChild(layer);
  }
  return layer;
}

function drawToast(): void {
  const host = toastEl?.offsetParent ? toastEl : floatingToastLayer();
  for (const layer of [toastEl, document.querySelector<HTMLElement>(".split-toast-layer.floating")])
    if (layer && layer !== host) render(nothing, layer);
  render(toastMsg ? html`<div class="split-toast" role="status">${toastMsg}</div>` : nothing, host);
}

export function beginSessionDrag(s: CoreSession): void {
  if (!s.id) return;
  const sessionId = s.id;
  beginPaneDrag(sessionTarget(sessionId, s.threadRef));
}

function beginPaneDrag(drag: PaneDrag): void {
  paneDrag = drag;
  if (splitState.active) refreshPaneDrag();
}

function refreshPaneDrag(): void {
  const drag = paneDrag;
  if (!drag) return;
  const addsTab = !drag.existing() && (dockApi?.panels.length ?? 0) < MAX_PANES;
  canvasHost?.classList.toggle("session-dragging", addsTab);
  drawStripDrops();
  syncAllZones();
}

function stripJoinable(drag = paneDrag): boolean {
  return Boolean(drag && !drag.existing() && (dockApi?.panels.length ?? 0) < MAX_PANES);
}

function drawStripDrops(): void {
  for (const s of stripDrops) s.draw();
}

export function endPaneDrag(): void {
  dropPreview?.hide();
  if (!paneDrag) return;
  paneDrag = null;
  canvasHost?.classList.remove("session-dragging");
  drawStripDrops();
  if (splitState.active) syncAllZones();
}

function syncAllZones(): void {
  for (const c of paneContents.values()) c.syncZones();
}

document.addEventListener("mousemove", (e) => {
  if (e.buttons === 0) endPaneDrag();
});

function showDropPreview(paneId: string, edge: DropEdge | "tab"): void {
  if (!dockApi || !canvasHost || !paneDrag || paneDrag.existing()) return;
  dropPreview ??= new SplitDropPreview(canvasHost);
  const session = sessionsState.list.find((s) => s.id === paneDrag?.params.sessionId);
  const title = session ? sessionTitle(session) : paneSeedTitle(paneDrag.params);
  dropPreview.show(dockApi, paneId, edge, title);
}

function zoneTpl(edge: DropEdge, label: string, onDrop: () => void, onOver?: () => void): TemplateResult {
  const over = (e: DragEvent): void => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    (e.currentTarget as HTMLElement).classList.add("over");
    onOver?.();
  };
  const leave = (e: DragEvent): void => {
    (e.currentTarget as HTMLElement).classList.remove("over");
    dropPreview?.hide();
  };
  const drop = (e: DragEvent): void => {
    e.preventDefault();
    onDrop();
  };
  return html`<div class="split-zone zone-${edge}" @dragover=${over} @dragleave=${leave} @drop=${drop}>
    <span>${label}</span>
  </div>`;
}

function splitZonesTpl(paneId: string, act: (edge: DropEdge) => () => void): TemplateResult {
  return html`
    ${(["left", "right", "top", "bottom"] as const).map((edge) =>
      zoneTpl(edge, "", act(edge), () => showDropPreview(paneId, edge)),
    )}
  `;
}

function paneZonesTpl(paneId: string): TemplateResult | typeof nothing {
  const drag = paneDrag;
  if (!dockApi || !drag) return nothing;
  const showing = drag.existing();
  if (showing)
    return showing.id === paneId
      ? zoneTpl("center", "Show here", () => {
          endPaneDrag();
          focusPane(paneId);
        })
      : nothing;
  const act = paneZoneAct(paneId);
  const canSplit = dockApi.panels.length < MAX_PANES && dockApi.groups.length < MAX_TILES;
  return html`${zoneTpl("center", "", act("center"), () => showDropPreview(paneId, "center"))}
  ${canSplit ? splitZonesTpl(paneId, act) : nothing}`;
}

function paneZoneAct(paneId: string): (edge: DropEdge) => () => void {
  return (edge) => () => {
    const drag = paneDrag;
    endPaneDrag();
    if (!drag) return;
    if (edge === "center") {
      openTargetInPane(paneId, drag);
      return;
    }
    if (focusExistingPane(drag.existing)) return;
    splitPane(paneId, edge, drag.params);
  };
}

export function drawCanvas(): void {
  if (!splitState.active || appState.currentView !== "chats" || !appState.mainEl) return;
  if (!ensureCanvas()) return;
  refreshHeaders();
}

function computeHeaderSignature(): string {
  return (dockApi?.panels ?? [])
    .map((p) => {
      const session = paneSession(p);
      const parent = session?.parentSessionId
        ? sessionsState.list.find((row) => row.id === session.parentSessionId)
        : undefined;
      return `${p.id}|${session?.id ?? ""}|${paneCrumb(p) ?? ""}|${paneTitle(p)}|${paneIsWorking(p)}|${paneBackground(p)?.label ?? ""}|${paneKindBadge(p)}|${session?.parentSessionId ?? ""}|${parent?.title ?? ""}|${session?.personaId ? personaName(session.personaId) : ""}|${session?.fireAndForget ? "fire" : ""}|${session?.awaitingInput ? "asks" : ""}|${paneHeaderExtraKey(session?.id)}|${paneLeadKey(p)}`;
    })
    .concat(botDetailsShown() ? "details" : "")
    .join("~");
}

onPaneHeaderExtrasChange(() => notifyPanesChanged());
onChatMembersChange((left) => {
  if (left) closePanels(dockApi?.panels.filter((panel) => panelParams(panel).sessionId === left) ?? []);
  for (const actions of groupActions) actions.draw();
});

export function notifyPanesChanged(): void {
  if (!splitState.active || !dockApi) return;
  if (computeHeaderSignature() === headerSignature) return;
  refreshHeaders();
}

function refreshHeaders(): void {
  headerSignature = computeHeaderSignature();
  for (const t of paneTabs) t.draw();
  for (const a of groupActions) a.draw();
  syncDocumentTitle();
  if (appState.currentView === "chats") syncUrlFromState();
}

export function singlePaneSessionId(): string | null {
  if (!dockApi || dockApi.panels.length !== 1) return null;
  const params = panelParams(dockApi.panels[0]!);
  return paneKindEntry(params) ? null : (params.sessionId ?? null);
}

function paneSession(panel: IDockviewPanel): CoreSession | undefined {
  const { sessionId } = panelParams(panel);
  return sessionId ? sessionsState.list.find((s) => s.id === sessionId) : undefined;
}

export function focusedPaneConversation(): Conversation | null {
  if (!splitState.active) return null;
  return paneContents.get(splitState.focusedId ?? "")?.conversation ?? null;
}

export function focusedPaneSession(): CoreSession | undefined {
  if (!splitState.active || !dockApi) return undefined;
  const panel = (splitState.focusedId && dockApi.getPanel(splitState.focusedId)) || dockApi.activePanel;
  return panel ? paneSession(panel) : undefined;
}

function headerSession(panel: IDockviewPanel): CoreSession | undefined {
  const params = panelParams(panel);
  const opening = sessionsState.openingKey;
  if (params.sessionId || !opening || dockApi?.panels.length !== 1 || paneKindEntry(params)) return paneSession(panel);
  return sessionsState.list.find((s) => s.id === opening);
}

export function singlePaneScopeId(): string | null {
  const panel = pagePanel();
  return panel && !paneKindEntry(panelParams(panel)) ? paneScopeId(panel) : null;
}

function paneChannel(panel: IDockviewPanel | null): Channel | undefined {
  if (!panel || !botRailLayout() || panel !== pagePanel() || paneKindEntry(panelParams(panel))) return undefined;
  return channelOf(headerSession(panel), paneScopeId(panel));
}

function paneBot(panel: IDockviewPanel | null): RailBot | undefined {
  if (!panel || dockApi?.panels.length !== 1 || paneKindEntry(panelParams(panel)) || paneChannel(panel))
    return undefined;
  const session = headerSession(panel);
  return session && !paneHeaderExtraKey(session.id) ? sessionBot(session) : undefined;
}

function paneLead(panel: IDockviewPanel | null): TemplateResult | typeof nothing {
  const bot = paneBot(panel);
  return bot ? botHeaderTpl(bot) : nothing;
}

function sharedThread(panel: IDockviewPanel): boolean {
  return botRailLayout() && pagePanes() && isThreadPane(panel);
}

function paneLeadKey(panel: IDockviewPanel): string {
  const channel = paneChannel(panel);
  if (channel) return channelHeadKey(channel);
  if (sharedThread(panel)) return threadHeadKey(headerSession(panel));
  return paneBot(panel)?.name ?? "";
}

export function singlePaneElement(): HTMLElement | null {
  const panel = pagePanel();
  if (!panel || paneKindEntry(panelParams(panel))) return null;
  return paneContents.get(panel.id)?.element ?? null;
}

function paneTitle(panel: IDockviewPanel): string {
  const params = panelParams(panel);
  const entry = paneKindEntry(params);
  if (entry) return entry.kind.title(entry.id);
  const session = headerSession(panel);
  if (session) return sessionTitle(session);
  return params.sessionId ? "Conversation" : "New session";
}

function paneKindBadge(panel: IDockviewPanel): number {
  const entry = paneKindEntry(panelParams(panel));
  return entry ? entry.kind.badge(entry.id) : 0;
}

function paneScopeId(panel: IDockviewPanel): string | null {
  const session = paneSession(panel);
  return session?.scopeId || panelParams(panel).scopeId || null;
}

function paneCrumb(panel: IDockviewPanel): string | null {
  const session = paneSession(panel);
  const scope = session ? contextScope(session) : paneScopeId(panel);
  const context = contextsState.list.find((c) => c.scopeId === scope);
  return scopeCrumb(scope, context?.name ?? null);
}

function paneIsWorking(panel: IDockviewPanel): boolean {
  const conv = paneContents.get(panel.id)?.conversation;
  const agent = conv?.state.agent;
  if (agent?.state.isStreaming || (conv && conv.state.pendingSend !== null)) return true;
  return Boolean(paneSession(panel)?.working);
}

function paneBackground(panel: IDockviewPanel): RowIndicators["background"] {
  const { sessionId, threadRef } = panelParams(panel);
  return conversationBackground(sessionsState.list, sessionId ?? null, threadRef ?? null);
}

class PaneContent implements IContentRenderer {
  readonly element: HTMLElement;
  conversation: Conversation | null = null;
  private kindPane: { dispose(): void } | null = null;
  private readonly chatEl: HTMLElement;
  private readonly zonesEl: HTMLElement;
  private readonly resize: ResizeObserver;
  private panelId = "";
  private params: PaneParams = {};
  private density: DensityTier = "full";
  private loaded = false;
  private disposed = false;
  private redrawOnResize: Array<() => void> = [];
  private visible = false;

  constructor() {
    this.element = document.createElement("div");
    this.element.className = "split-pane-content";
    this.chatEl = document.createElement("div");
    this.chatEl.className = "split-pane-chat";
    this.zonesEl = document.createElement("div");
    this.zonesEl.className = "split-zones";
    this.element.append(this.chatEl, this.zonesEl);
    this.element.addEventListener("focusin", () => focusPane(this.panelId));
    this.resize = new ResizeObserver(() => this.syncDensity());
  }

  private ensureConversation(): Conversation {
    this.conversation ??= createConversation({
      pane: true,
      ownsUrl: false,
      container: () => this.chatEl,
      claimContainer: () => this.chatEl,
      visible: () => splitState.active && appState.currentView === "chats" && this.visible,
      density: () => this.density,
      onDensityChange: (handler) => this.redrawOnResize.push(handler),
      ensureDeliveryStream,
      timeline: () => Boolean(this.params.timeline),
      threadOf: threadPaneSessionId,
      onState: (paneState) => {
        notePaneSession(this.panelId, paneState.sessionId, paneState.threadRef);
        notifyPanesChanged();
      },
      onExpand: () => {
        const panel = dockApi?.getPanel(this.panelId);
        if (panel && !panel.api.isMaximized()) panel.api.maximize();
      },
    });
    return this.conversation;
  }

  init(p: GroupPanelPartInitParameters): void {
    this.panelId = p.api.id;
    this.visible = p.api.isVisible;
    this.params = (p.params ?? {}) as PaneParams;
    this.element.dataset.paneId = this.panelId;
    focusComposerOnPaneClick(this.element, () => p.api.isActive);
    paneContents.set(this.panelId, this);
    this.resize.observe(this.element);
    this.syncZones();
    p.api.onDidDimensionsChange(() => this.syncDensity());
    p.api.onDidVisibilityChange((e) => {
      this.visible = e.isVisible;
      if (!e.isVisible) return;
      if (!this.loaded) {
        void this.load();
        return;
      }
      this.syncDensity();
      this.conversation?.redraw();
      this.conversation?.scrollToBottom();
    });
    if (p.api.isVisible) void this.load();
  }

  private syncDensity(): void {
    const next = paneDensity(this.element);
    if (!next) return;
    const changed = next !== this.density;
    this.element.dataset.density = this.density = next;
    if (!changed) return;
    for (const handler of this.redrawOnResize) handler();
  }

  private async load(): Promise<void> {
    if (this.loaded || this.disposed) return;
    this.loaded = true;
    this.syncDensity();
    const { sessionId, threadRef, scopeId } = this.params;
    const entry = paneKindEntry(this.params);
    if (entry) {
      this.kindPane = entry.kind.mount({
        host: this.chatEl,
        id: entry.id,
        density: () => this.density,
        onDensityChange: (handler) => this.redrawOnResize.push(handler),
      });
      return;
    }
    const conversation = this.ensureConversation();
    const wanted =
      sessionId ?? (threadRef ? (sessionsState.list.find((s) => s.threadRef === threadRef)?.id ?? null) : null);
    if (!wanted) {
      if (threadRef) {
        conversation.mountContinuable(threadRef, null, scopeId ?? null, []);
        return;
      }
      const context = scopeId ? contextsState.list.find((c) => c.scopeId === scopeId) : undefined;
      const scoped = scopeId && (context || this.params.timeline);
      conversation.newChat(scoped ? { scopeId, name: context?.name ?? null } : undefined);
      return;
    }
    const isCurrent = conversation.mountLoadingPane();
    let session = sessionsState.list.find((s) => s.id === wanted);
    if (!session) {
      await sessionsReady();
      if (this.disposed || !isCurrent()) return;
      session = sessionsState.list.find((s) => s.id === wanted);
    }
    if (!session) {
      await refreshSessions({ silent: true });
      if (this.disposed || !isCurrent()) return;
      session = sessionsState.list.find((s) => s.id === wanted);
    }
    if (!session) {
      const page = await fetchTranscript(wanted, { tailTurns: TAIL_TURNS }).catch(swallowAs("web-ui: open pane", null));
      if (this.disposed || !isCurrent()) return;
      session = page?.session;
      if (!session) {
        conversation.mountLoadError(() => {
          this.loaded = false;
          void this.load();
        });
        return;
      }
      await openSessionInto(conversation, session, Promise.resolve(page));
      if (this.disposed) return;
      refreshHeaders();
      return;
    }
    await openSessionInto(conversation, session);
    if (this.disposed) return;
    refreshHeaders();
  }

  update(p: { params: Record<string, unknown> }): void {
    this.params = (p.params ?? {}) as PaneParams;
  }

  syncZones(): void {
    render(paneDrag ? paneZonesTpl(this.panelId) : nothing, this.zonesEl);
  }

  dispose(): void {
    this.disposed = true;
    this.resize.disconnect();
    paneContents.delete(this.panelId);
    this.kindPane?.dispose();
    this.kindPane = null;
    if (this.conversation) disposeConversation(this.conversation);
  }
}

function sessionParent(sessionId: string): CoreSession | undefined {
  const parentId = sessionsState.list.find((row) => row.id === sessionId)?.parentSessionId;
  const parent = parentId ? sessionsState.list.find((row) => row.id === parentId) : undefined;
  return parent && isMainChat(parent) ? undefined : parent;
}

type SessionAction = { label: string; aria?: string; glyph: Parameters<typeof icon>[0]; cls?: string; run: () => void };

function sessionActionItems(sessionId: string, panelId: string): SessionAction[] {
  const parent = sessionParent(sessionId);
  const session = sessionsState.list.find((row) => row.id === sessionId);
  const items: SessionAction[] = [];
  if (parent) {
    items.push({
      label: `Back to ${sessionTitle(parent)}`,
      aria: `Back to parent: ${sessionTitle(parent)}`,
      glyph: ArrowUpLeft,
      run: () => {
        focusPane(panelId);
        void openSession(parent);
      },
    });
  }
  items.push(
    {
      label: "Share conversation",
      glyph: Link,
      cls: "split-tab-share",
      run: () => {
        void openSessionShare(sessionId);
      },
    },
    session && isMainChat(session)
      ? {
          label: "Clear chat",
          glyph: Eraser,
          cls: "split-tab-clear",
          run: () => {
            void clearMainChatById(sessionId);
          },
        }
      : {
          label: "Archive session",
          glyph: Archive,
          cls: "split-tab-archive",
          run: () => {
            archiveSessionById(sessionId);
          },
        },
  );
  return items;
}

function sessionActions(sessionId: string, panelId: string, cls: string): TemplateResult {
  const header = cls === "split-group-session-action";
  const base = header ? ["session-tool"] : ["icon-btn", "subtle"];
  return html`${sessionActionItems(sessionId, panelId).map(
    (a) =>
      html`<button
        type="button"
        class=${[...base, cls, a.cls].filter(Boolean).join(" ")}
        ${tip(a.label)}
        aria-label=${a.aria ?? a.label}
        @click=${a.run}
      >
        ${icon(a.glyph, header ? 15 : 13)}
      </button>`,
  )}`;
}

let tabMenu: { panelId: string; anchor: HTMLElement } | null = null;

function toggleTabMenu(panelId: string, anchor: HTMLElement): void {
  tabMenu = tabMenu?.panelId === panelId ? null : { panelId, anchor };
  for (const a of groupActions) a.draw();
}

const placeBelow =
  (anchor: HTMLElement) =>
  (el?: Element): void => {
    if (!(el instanceof HTMLElement)) return;
    const rect = anchor.getBoundingClientRect();
    el.style.position = "fixed";
    el.style.top = `${rect.bottom + 6}px`;
    el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - el.offsetWidth - 8))}px`;
    el.style.right = "auto";
  };

class PaneTab implements ITabRenderer {
  readonly element: HTMLElement;
  private panelId = "";
  private panel: IDockviewPanel | null = null;
  private inStrip = false;

  constructor() {
    this.element = document.createElement("span");
    this.element.className = "split-pane-title";
  }

  init(p: TabPartInitParameters): void {
    this.panelId = p.api.id;
    this.inStrip = p.tabLocation === "header";
    if (this.inStrip) paneTabs.add(this);
    this.draw();
  }

  update(): void {
    this.draw();
  }

  draw(): void {
    this.panel ??= dockApi?.getPanel(this.panelId) ?? null;
    const panel = this.panel;
    if (!panel) return;
    const entry = paneKindEntry(panelParams(panel));
    if (entry) {
      const title = entry.kind.title(entry.id);
      const count = entry.kind.badge(entry.id);
      render(
        html`
          <span class="pane-kind-glyph">${icon(entry.kind.glyph, 12)}</span>
          <span class="split-pane-title-text">${title}</span>
          ${count > 0 ? html`<span class="pane-kind-count" title=${`${count} waiting on you`}>${count}</span>` : nothing}
          ${
            this.inStrip
              ? html`<span class="split-tab-actions"
                  ><button
                    class="icon-btn subtle split-tab-close"
                    type="button"
                    ${tip("Close pane")}
                    aria-label="Close pane"
                    @click=${(e: Event) => {
                      e.stopPropagation();
                      closePanels([panel]);
                    }}
                  >
                    ${icon(X, 13)}
                  </button></span
                >`
              : nothing
          }
        `,
        this.element,
      );
      return;
    }
    const channel = paneChannel(panel);
    this.element.classList.toggle("shared-head", Boolean(channel) || sharedThread(panel));
    if (channel && (panelParams(panel).timeline || !headerSession(panel)?.parentSessionId)) {
      render(channelHeadTpl(channel), this.element);
      return;
    }
    if (sharedThread(panel)) {
      render(
        threadHeadTpl(headerSession(panel), () => {
          const navigation = channelPageScope() ? beginNavigation() : null;
          try {
            closePanels([panel]);
          } finally {
            if (navigation && endNavigation(navigation)) syncUrlFromState(undefined, "push");
          }
        }),
        this.element,
      );
      return;
    }
    const title = paneTitle(panel);
    const crumb = paneChannel(panel) ? null : paneCrumb(panel);
    const working = paneIsWorking(panel);
    const background = paneBackground(panel);
    const sessionId = panelParams(panel).sessionId ?? paneSession(panel)?.id;
    const parent = sessionId ? sessionParent(sessionId) : undefined;
    const shown = headerSession(panel);
    const named = !(shown && paneBot(panel) && isMainChat(shown));
    render(
      html`
        ${working ? workingMark() : nothing}
        ${
          crumb
            ? html`<span class="split-pane-crumb">${crumb}</span><span class="split-pane-crumb-sep">/</span>`
            : nothing
        }
        ${
          parent
            ? html`<button
                  type="button"
                  class="split-pane-parent"
                  aria-label=${`Back to parent: ${sessionTitle(parent)}`}
                  ${tip(sessionTitle(parent))}
                  @pointerdown=${(event: Event) => event.stopPropagation()}
                  @click=${(event: Event) => {
                    event.stopPropagation();
                    focusPane(panel.id);
                    void openSession(parent);
                  }}
                >
                  <span class="split-pane-parent-icon">${icon(ArrowUpLeft, 13)}</span
                  ><span class="split-pane-parent-label">${sessionTitle(parent)}</span></button
                ><span class="split-pane-crumb-sep">/</span>`
            : nothing
        }
        ${named ? html`<span class="split-pane-title-text" dir="auto">${title}</span>` : nothing}
        ${paneHeaderExtra(paneSession(panel)?.id) ?? (paneBot(panel) ? nothing : sessionPersonaChip(paneSession(panel)))}
        ${paneSession(panel)?.fireAndForget ? fireAndForgetMark() : nothing}
        ${
          background
            ? html`<span class="bg-chip" aria-label=${background.label} ${tip(background.label)}
                >${backgroundIcons(background)}</span
              >`
            : nothing
        }
        ${
          this.inStrip
            ? html`<span class="split-tab-actions">
                ${
                  sessionId
                    ? html`<span class="split-tab-session" @click=${(e: Event) => e.stopPropagation()}
                          >${sessionActions(sessionId, panel.id, "")}</span
                        ><button
                          class="icon-btn subtle split-tab-more"
                          type="button"
                          ${tip("Session actions")}
                          aria-label="Session actions"
                          aria-haspopup="menu"
                          @click=${(e: Event) => {
                            e.stopPropagation();
                            toggleTabMenu(panel.id, e.currentTarget as HTMLElement);
                          }}
                        >
                          ${icon(ChevronDown, 13)}
                        </button>`
                    : nothing
                }
                <button
                  class="icon-btn subtle split-tab-close"
                  type="button"
                  ${tip("Close pane")}
                  aria-label="Close pane"
                  @click=${(e: Event) => {
                    e.stopPropagation();
                    closePanels([panel]);
                  }}
                >
                  ${icon(X, 13)}
                </button></span
              >`
            : nothing
        }
      `,
      this.element,
    );
  }

  dispose(): void {
    paneTabs.delete(this);
  }
}

class StripDrop implements IHeaderActionsRenderer {
  readonly element: HTMLElement;
  private group: IDockviewGroupPanel | null = null;

  constructor() {
    this.element = document.createElement("div");
    this.element.className = "split-zones strip-zones";
  }

  init(props: IGroupHeaderProps): void {
    this.group = props.group;
    stripDrops.add(this);
    this.draw();
  }

  draw(): void {
    const group = this.group;
    render(
      group && stripJoinable()
        ? zoneTpl(
            "center",
            "Open as tab",
            () => {
              const drag = paneDrag;
              endPaneDrag();
              const anchor = group.activePanel ?? group.panels[0];
              if (!drag || !anchor || focusExistingPane(drag.existing)) return;
              tabIntoPane(anchor.id, drag.params);
            },
            () => {
              const anchor = group.activePanel ?? group.panels[0];
              if (anchor) showDropPreview(anchor.id, "tab");
            },
          )
        : nothing,
      this.element,
    );
  }

  dispose(): void {
    stripDrops.delete(this);
  }
}

class GroupActions implements IHeaderActionsRenderer {
  readonly element: HTMLElement;
  private activePanelChange: DockviewIDisposable | null = null;
  private props: IGroupHeaderProps | null = null;
  private menuOpen = false;

  constructor() {
    this.element = document.createElement("span");
    this.element.className = "split-pane-actions";
  }

  init(props: IGroupHeaderProps): void {
    this.props = props;
    groupActions.add(this);
    this.activePanelChange = props.group.api.onDidActivePanelChange(() => this.draw());
    document.addEventListener("click", this.onDocClick);
    this.draw();
  }

  private readonly onDocClick = (e: Event): void => {
    if (!this.menuOpen && !tabMenu) return;
    const tools = this.element.querySelector(".split-tools");
    if (tools && e.composedPath().includes(tools)) return;
    this.menuOpen = false;
    tabMenu = null;
    this.draw();
  };

  private readonly placeMenu = (el?: Element): void => {
    if (!(el instanceof HTMLElement)) return;
    const rect = this.element.querySelector(".split-tools-btn")?.getBoundingClientRect();
    if (!rect) return;
    el.style.position = "fixed";
    el.style.top = `${rect.bottom + 6}px`;
    el.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
    el.style.left = "auto";
  };

  draw(): void {
    const props = this.props;
    if (!props) return;
    const activePanel = (): IDockviewPanel | null => {
      const g = dockApi?.groups.find((x) => x.id === props.group.id);
      return g?.activePanel ?? g?.panels[0] ?? null;
    };
    const panel = activePanel();
    const scope = panel ? paneScopeId(panel) : null;
    const single = pagePanes();
    const sessionId =
      panel && !paneKindEntry(panelParams(panel)) ? (panelParams(panel).sessionId ?? paneSession(panel)?.id) : null;
    BotChip.groups.get(props.group.id)?.draw(panel);
    if (panel && (sharedThread(panel) || panelParams(panel).timeline)) {
      this.element.classList.remove("menu-open");
      render(nothing, this.element);
      return;
    }
    const maximized = props.api.isMaximized();
    if (single) this.menuOpen = false;
    const closeMenu = (): void => {
      this.menuOpen = false;
      this.draw();
    };
    const addSplit = (edge: SplitEdge): void => {
      const p = activePanel();
      closeMenu();
      if (p) splitPane(p.id, edge, {});
    };
    const menu = this.menuOpen
      ? html`
          <div
            class="session-menu-popover split-tools-menu"
            role="menu"
            ${ref(this.placeMenu)}
            @click=${(e: Event) => e.stopPropagation()}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key !== "Escape") return;
              e.stopPropagation();
              closeMenu();
              this.element.querySelector<HTMLButtonElement>(".split-tools-btn")?.focus();
            }}
          >
            <button class="session-menu-option" type="button" role="menuitem" @click=${() => addSplit("right")}>
              ${icon(Columns2, 15)}<span>New pane to the right</span>
            </button>
            <button class="session-menu-option" type="button" role="menuitem" @click=${() => addSplit("bottom")}>
              ${icon(Rows2, 15)}<span>New pane below</span>
            </button>
            <button
              class="session-menu-option"
              type="button"
              role="menuitem"
              @click=${() => {
                closeMenu();
                if (maximized) props.api.exitMaximized();
                else props.api.maximize();
              }}
            >
              ${icon(maximized ? Shrink : Maximize2, 15)}<span
                >${maximized ? "Restore split view (Esc)" : "Expand pane"}</span
              >
            </button>
          </div>
        `
      : nothing;
    const buttons: { label: string; glyph: TemplateResult | SVGElement; cls?: string; run: () => void }[] = [
      {
        label: maximized ? "Restore split view" : "Expand pane",
        glyph: icon(maximized ? Shrink : Maximize2, 14),
        run: () => {
          const p = activePanel();
          if (!p) return;
          if (p.api.isMaximized()) p.api.exitMaximized();
          else p.api.maximize();
        },
      },
      {
        label: "Close pane",
        glyph: icon(X, 15),
        cls: " split-group-close",
        run: () => {
          const g = dockApi?.groups.find((x) => x.id === props.group.id);
          if (g) closePanels([...g.panels]);
        },
      },
    ];
    const headerButton = (b: (typeof buttons)[number]): TemplateResult =>
      html`<button
        class="icon-btn subtle${b.cls ?? ""}"
        type="button"
        ${tip(b.label)}
        aria-label=${b.label}
        @click=${b.run}
      >
        ${b.glyph}
      </button>`;
    const menuPanel = tabMenu ? props.group.panels.find((p) => p.id === tabMenu?.panelId) : undefined;
    const menuSession = menuPanel ? (panelParams(menuPanel).sessionId ?? paneSession(menuPanel)?.id) : undefined;
    const tabMenuTpl =
      tabMenu && menuPanel && menuSession
        ? html`<div
            class="session-menu-popover split-tools-menu split-tab-menu"
            role="menu"
            ${ref(placeBelow(tabMenu.anchor))}
            @click=${(e: Event) => e.stopPropagation()}
          >
            ${sessionActionItems(menuSession, menuPanel.id).map(
              (a) => html`
                <button
                  class="session-menu-option"
                  type="button"
                  role="menuitem"
                  @click=${() => {
                    tabMenu = null;
                    this.draw();
                    a.run();
                  }}
                >
                  ${icon(a.glyph, 15)}<span>${a.label}</span>
                </button>
              `,
            )}
          </div>`
        : nothing;
    this.element.classList.toggle("menu-open", this.menuOpen || tabMenuTpl !== nothing);
    render(
      html`${
        single
          ? nothing
          : html`<span class="split-tools">
              <button
                class="icon-btn subtle split-tools-btn ${this.menuOpen ? "active" : ""}"
                type="button"
                ${tip("Pane layout")}
                aria-label="Pane layout"
                aria-haspopup="menu"
                aria-expanded=${this.menuOpen ? "true" : "false"}
                @click=${() => {
                  tabMenu = null;
                  this.menuOpen = !this.menuOpen;
                  this.draw();
                }}
              >
                ${icon(Columns2, 15)}
              </button>
              ${menu}
            </span>`
      }
      ${
        panel &&
        !paneKindEntry(panelParams(panel)) &&
        !paneHeaderExtraKey(sessionId ?? undefined) &&
        !paneChannel(panel)
          ? membersButtonTpl(scope, { sessionId: sessionId ?? null, title: paneSession(panel)?.title?.trim() ?? "" })
          : nothing
      }
      ${sessionId ? sessionActions(sessionId, panel!.id, "split-group-session-action") : nothing}
      ${single ? nothing : buttons.map(headerButton)}${tabMenuTpl}`,
      this.element,
    );
  }

  dispose(): void {
    document.removeEventListener("click", this.onDocClick);
    groupActions.delete(this);
    this.activePanelChange?.dispose();
    this.props = null;
  }
}

function notePaneSession(paneId: string, sessionId: string | null, threadRef: string | null): void {
  const panel = dockApi?.getPanel(paneId);
  if (!panel) return;
  const params = panelParams(panel);
  if (params.sessionId || (!sessionId && (!threadRef || threadRef === params.threadRef))) return;
  if (params.timeline && sessionId) {
    resetTimelinePane(panel, sessionId);
    return;
  }
  panel.api.updateParameters({
    ...(sessionId ? { sessionId } : {}),
    ...(threadRef ? { threadRef } : {}),
  });
  persist();
  refreshHeaders();
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && paneDrag) {
    endPaneDrag();
    return;
  }
  if (e.key === "Escape" && splitState.active && dockApi?.hasMaximizedGroup()) dockApi.exitMaximizedGroup();
});

window.addEventListener("qm:cycle-tab", (e) => {
  const step = (e as CustomEvent<unknown>).detail;
  if (!dockApi || !canvasHost?.isConnected || (step !== 1 && step !== -1)) return;
  const group = dockApi.groups.find((g) => g.element.contains(document.activeElement)) ?? dockApi.activeGroup;
  const panels = group?.panels ?? [];
  const at = group?.activePanel ? panels.indexOf(group.activePanel) : -1;
  if (panels.length < 2 || at < 0) return;
  activatePanel(panels[(at + step + panels.length) % panels.length]);
});
