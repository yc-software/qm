import "./split.css";
import { createDockview, type DockviewApi, type SerializedDockview } from "dockview-core";
import { swallow } from "../../chassis/src/errors.ts";
import { ensureDeliveryStream, mainConversation } from "./conversations";
import type { Conversation } from "./conv-types";
import type { CoreSession, UiStateRecord } from "./core-bridge";
import { focusPaneComposer } from "./pane-focus";
import { paneKindEntry } from "./pane-kinds";
import { openSession, renderList, sessionsState } from "./sessions";
import { renderSidebarTop, switchView, syncDocumentTitle, syncUrlFromState } from "./shell";
import { appState } from "./shell-state";
import {
  activatePanel,
  addPane,
  besideOf,
  canvas,
  closePanels,
  paneIsBlank,
  paneSession,
  paneShowing,
  paneTitle,
  paneViews,
  panelParams,
  persist,
  persistPending,
  persistSoon,
  replacePane,
  revealExisting,
  revealPane,
  sessionTarget,
  splitPane,
  splitState,
} from "./split-dock";
import { disposePaneDrag, refreshPaneDrag, StripDrop } from "./split-drag";
import { drawHeaders, forgetHeaders, PaneActions, PaneTab, refreshHeaders, toggleExpandedAt } from "./split-header";
import { layoutNeedsSessionList, MAX_PANES, splitTheme } from "./split-layout";
import { PaneContent } from "./split-pane";
import { newerRemoteLayout, savedLayout, sendCanvas } from "./split-store";
import { preserveTranscriptScroll } from "./transcript-viewport";
import { isCompactLayout, onPhoneChange } from "./viewport";

let pendingLayout: SerializedDockview | null = null;

function flushCanvas(): void {
  persistPending();
  sendCanvas({ keepalive: true });
}

window.addEventListener("pagehide", flushCanvas);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushCanvas();
});

function buildDock(host: HTMLElement): DockviewApi {
  const dockEl = document.createElement("div");
  dockEl.className = "split-dock";
  host.appendChild(dockEl);
  const api = createDockview(dockEl, {
    theme: splitTheme,
    disableTabsOverflowList: true,
    createComponent: () => new PaneContent(),
    createTabComponent: () => new PaneTab(),
    createRightHeaderActionComponent: () => new PaneActions(),
    createPrefixHeaderActionComponent: () => new StripDrop(),
    singleTabMode: "fullwidth",
    disableFloatingGroups: true,
  });
  let restoreScroll = () => {};
  api.onWillMutateLayout(() => {
    restoreScroll = preserveTranscriptScroll(host);
  });
  api.onDidMutateLayout(() => {
    restoreScroll();
    restoreScroll = () => {};
  });
  const box = (dockEl.querySelector(":scope > .dv-dockview") ?? dockEl).getBoundingClientRect();
  if (box.width > 0) api.layout(box.width, box.height, true);
  api.onDidAddGroup((group) => {
    if (!host.classList.contains("settled")) return;
    group.element.classList.add("pane-entering");
    group.element.addEventListener("animationend", () => group.element.classList.remove("pane-entering"), {
      once: true,
    });
  });
  dockEl.addEventListener("dragstart", (e) => {
    const strip = e.target instanceof Element ? e.target.closest(".dv-tabs-and-actions-container") : null;
    const group = strip && api.groups.find((g) => g.element.contains(strip));
    if (!group) return;
    const tab = (e.target as Element).closest(".dv-tab");
    const panel = tab ? group.panels[[...strip.querySelectorAll(".dv-tab")].indexOf(tab)] : group.activePanel;
    host.classList.add("pane-dragging");
    host.style.setProperty("--pane-moving", JSON.stringify(panel ? paneTitle(panel) : ""));
  });
  let single: boolean | null = null;
  api.onDidLayoutChange(() => {
    if (single !== (api.panels.length === 1)) {
      single = api.panels.length === 1;
      host.classList.toggle("single-pane", single);
      drawHeaders();
    }
    if (appState.currentView === "chats") syncUrlFromState();
    refreshPaneDrag();
    persistSoon();
  });
  api.onDidActivePanelChange((e) => {
    splitState.focusedId = e.panel?.id ?? null;
    renderSidebarTop();
    renderList();
    if (e.panel) focusPaneComposer(paneViews.get(e.panel.id)?.element);
  });
  api.onDidMaximizedGroupChange(() => {
    drawHeaders();
    persistSoon();
  });
  dockEl.addEventListener("dblclick", (e) => toggleExpandedAt(e.target));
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

function disposeDock(): void {
  disposePaneDrag();
  canvas.api?.dispose();
  canvas.api = null;
  paneViews.clear();
  forgetHeaders();
}

function ensureCanvas(): boolean {
  if (!appState.mainEl) return false;
  if (canvas.host && canvas.api) {
    if (canvas.host.parentElement !== appState.mainEl) appState.mainEl.replaceChildren(canvas.host);
    return true;
  }
  disposeDock();
  const host = document.createElement("div");
  host.className = "split-canvas";
  host.style.setProperty("--split-gap", `${splitTheme.gap}px`);
  appState.mainEl.replaceChildren(host);
  canvas.host = host;
  mainConversation().state.host = null;
  canvas.api = buildDock(host);
  const layout = canvas.lastLayout ?? pendingLayout;
  pendingLayout = null;
  try {
    if (layout) canvas.api.fromJSON(layout);
  } catch (e) {
    swallow("web-ui: restore split layout", e);
    disposeDock();
    host.replaceChildren();
    canvas.lastLayout = null;
    canvas.api = buildDock(host);
  }
  host.classList.add("settled");
  ensureDeliveryStream();
  splitState.focusedId = canvas.api.activePanel?.id ?? canvas.api.panels[0]?.id ?? null;
  syncDocumentTitle();
  return true;
}

onPhoneChange((phone) => {
  if (phone) {
    if (!splitState.active) return;
    const focused = focusedPaneSession();
    if (canvas.api) canvas.lastLayout = canvas.api.toJSON();
    canvas.suspended = true;
    splitState.active = false;
    splitState.focusedId = null;
    disposeDock();
    canvas.host = null;
    syncDocumentTitle();
    renderSidebarTop();
    if (appState.currentView !== "chats") return;
    if (focused) void openSession(focused, undefined, undefined, "replace");
    else mainConversation().newChat();
    return;
  }
  if (!canvas.suspended && splitState.active) return;
  canvas.suspended = false;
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
  splitState.active = false;
  splitState.focusedId = null;
  syncDocumentTitle();
  persist();
  disposeDock();
  canvas.host = null;
  renderSidebarTop();
}

function adoptLayout(layout: SerializedDockview | null): void {
  pendingLayout = isCompactLayout() ? null : layout;
  splitState.active = pendingLayout !== null;
}

export function loadPersistedSplit(): void {
  adoptLayout(savedLayout());
}

export async function adoptRemoteSplit(pending: Promise<UiStateRecord | null>): Promise<void> {
  const newer = await newerRemoteLayout(pending);
  if (newer) adoptLayout(newer.layout);
}

export function restoredCanvasNeedsSessionList(): boolean {
  return pendingLayout !== null && layoutNeedsSessionList(pendingLayout);
}

export function mountRestoredCanvas(restoreOnly = false): boolean {
  if (isCompactLayout() || (restoreOnly && !splitState.active)) return false;
  splitState.active = true;
  if (!ensureCanvas() || !canvas.api) return false;
  if (canvas.api.panels.length === 0) addPane({});
  renderSidebarTop();
  renderList();
  return true;
}

function canvasInChats(): DockviewApi | null {
  if (!mountRestoredCanvas()) return null;
  if (appState.currentView !== "chats") switchView("chats");
  return ensureCanvas() ? canvas.api : null;
}

export function sessionInCanvas(sessionId: string): boolean {
  return splitState.active && paneShowing(sessionId) !== null;
}

export function sessionBeside(sessionId: string): boolean {
  const showing = splitState.active ? paneShowing(sessionId) : null;
  return showing !== null && !(showing.api.isActive && showing.api.isGroupActive);
}

export function closeSessionSurfaces(sessionId: string): boolean {
  if (!sessionId) return false;
  if (splitState.active && canvas.api) {
    const showing = canvas.api.panels.filter((p) => panelParams(p).sessionId === sessionId);
    if (showing.length) closePanels(showing);
    return showing.length > 0;
  }
  const conv = mainConversation();
  if (conv.state.sessionId !== sessionId) return false;
  conv.newChat();
  return true;
}

function focusedPaneId(): string {
  return splitState.focusedId ?? canvas.api?.activePanel?.id ?? canvas.api?.panels[0]?.id ?? "";
}

export function splitInterceptsOpen(s: CoreSession): Conversation | null {
  if (!splitState.active || appState.currentView !== "chats") return null;
  const panel = replacePane(focusedPaneId(), {
    ...sessionTarget(s.id, s.threadRef),
    params: { scopeId: s.scopeId },
  });
  renderList();
  return panel ? (paneViews.get(panel.id)?.conversation ?? null) : null;
}

export function openBackgroundInCanvas(s: CoreSession): boolean {
  if (!s.id || !mountRestoredCanvas() || !canvas.api) return false;
  const showing = paneShowing(s.id);
  if (showing) activatePanel(showing);
  else replacePane(focusedPaneId(), sessionTarget(s.id, s.threadRef));
  const opened = paneShowing(s.id);
  if (opened) paneViews.get(opened.id)?.conversation?.requestBackgroundPanel(s.id, s.threadRef);
  if (!showing) renderList();
  return true;
}

export function openSessionBeside(s: CoreSession): boolean {
  const api = s.id ? canvasInChats() : null;
  const anchor = api?.activePanel ?? api?.panels[0];
  if (!anchor) return false;
  const target = sessionTarget(s.id, s.threadRef);
  if (revealExisting(target)) return true;
  if (paneIsBlank(anchor)) replacePane(anchor.id, target);
  else splitPane(anchor.id, besideOf(anchor), target.params);
  renderList();
  return true;
}

export function startNewChatInCanvas(scopeId?: string, threadRef?: string): Conversation | null {
  const api = canvasInChats();
  const target = api?.activePanel ?? api?.panels[0];
  if (!api || !target) return null;
  const params = { ...(scopeId ? { scopeId } : {}), ...(threadRef ? { threadRef } : {}) };
  const replace = api.panels.length === 1 || api.panels.length >= MAX_PANES;
  const fresh =
    !replace && api.groups.length === 2
      ? splitPane(target.id, besideOf(target), params)
      : addPane(params, { referencePanel: target.id, direction: "within" });
  if (!fresh) return null;
  if (replace) api.removePanel(target);
  fresh.api.setActive();
  persist();
  return paneViews.get(fresh.id)?.conversation ?? null;
}

export function drawCanvas(): void {
  if (!splitState.active || appState.currentView !== "chats" || !appState.mainEl) return;
  if (ensureCanvas()) refreshHeaders();
}

export function singlePaneSessionId(): string | null {
  if (canvas.api?.panels.length !== 1) return null;
  const params = panelParams(canvas.api.panels[0]!);
  return paneKindEntry(params) ? null : (params.sessionId ?? null);
}

export function focusedPaneConversation(): Conversation | null {
  if (!splitState.active) return null;
  return paneViews.get(splitState.focusedId ?? "")?.conversation ?? null;
}

export function focusedPaneSession(): CoreSession | undefined {
  if (!splitState.active || !canvas.api) return undefined;
  const panel = (splitState.focusedId && canvas.api.getPanel(splitState.focusedId)) || canvas.api.activePanel;
  return panel ? paneSession(panel) : undefined;
}

function panesInReadingOrder(api: DockviewApi): HTMLElement[] {
  const boxes = api.groups.map((g) => ({ el: g.element, box: g.element.getBoundingClientRect() }));
  return boxes.sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left).map((b) => b.el);
}

document.addEventListener("keydown", (e) => {
  const api = splitState.active && canvas.host?.isConnected ? canvas.api : null;
  if (!api) return;
  if (e.key === "Escape" && api.hasMaximizedGroup()) api.exitMaximizedGroup();
  if (e.key !== "`" || !e.ctrlKey || e.metaKey || e.altKey || api.groups.length < 2) return;
  e.preventDefault();
  const order = panesInReadingOrder(api);
  const at = order.indexOf(api.activeGroup?.element ?? order[0]!);
  const next = order[(at + (e.shiftKey ? -1 : 1) + order.length) % order.length];
  const panel = api.groups.find((g) => g.element === next)?.activePanel;
  if (panel) revealPane(panel);
});

window.addEventListener("qm:cycle-tab", (e) => {
  const step = (e as CustomEvent<unknown>).detail;
  const api = canvas.api;
  if (!api || !canvas.host?.isConnected || (step !== 1 && step !== -1)) return;
  const group = api.groups.find((g) => g.element.contains(document.activeElement)) ?? api.activeGroup;
  const panels = group?.panels ?? [];
  const at = group?.activePanel ? panels.indexOf(group.activePanel) : -1;
  if (panels.length < 2 || at < 0) return;
  activatePanel(panels[(at + step + panels.length) % panels.length]!);
});
