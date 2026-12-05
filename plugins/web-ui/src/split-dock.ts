import type { DockviewApi, IDockviewPanel, SerializedDockview } from "dockview-core";
import { swallow } from "../../chassis/src/errors.ts";
import { contextsState, scopeTitle } from "./contexts";
import type { Conversation } from "./conv-types";
import type { CoreSession } from "./core-bridge";
import { paneKindEntry } from "./pane-kinds";
import { preservingFocus } from "./pane-focus";
import { conversationBackground, rowIndicators, type RowIndicators } from "./session-list";
import { sessionsState, sessionTitle } from "./sessions";
import { besideEdge, edgeToDirection, MAX_PANES, type SplitEdge } from "./split-layout";
import { saveCanvas } from "./split-store";

export const splitState = {
  active: false,
  focusedId: null as string | null,
};

export interface PaneParams {
  sessionId?: string;
  threadRef?: string;
  scopeId?: string;
  [kindParamsKey: string]: string | undefined;
}

export interface PaneTarget {
  params: PaneParams;
  existing(): IDockviewPanel | null;
}

interface PaneView {
  readonly element: HTMLElement;
  conversation: Conversation | null;
}

export const canvas = {
  host: null as HTMLElement | null,
  api: null as DockviewApi | null,
  lastLayout: null as SerializedDockview | null,
  suspended: false,
};

export const paneViews = new Map<string, PaneView>();

let persistTimer: number | null = null;

export function persist(): void {
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = null;
  if (canvas.suspended) return;
  try {
    if (canvas.api) canvas.lastLayout = canvas.api.toJSON();
  } catch (e) {
    swallow("web-ui: read split layout", e);
    return;
  }
  saveCanvas(splitState.active, canvas.lastLayout);
}

export function persistSoon(): void {
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(persist, 150);
}

export function persistPending(): void {
  if (persistTimer !== null) persist();
}

export function panelParams(panel: IDockviewPanel): PaneParams {
  return (panel.params ?? {}) as PaneParams;
}

export function paneShowing(sessionId: string): IDockviewPanel | null {
  return canvas.api?.panels.find((p) => panelParams(p).sessionId === sessionId) ?? null;
}

export function sessionTarget(sessionId: string, threadRef: string): PaneTarget {
  return {
    params: sessionId ? { sessionId, threadRef } : { threadRef },
    existing: () =>
      sessionId
        ? paneShowing(sessionId)
        : (canvas.api?.panels.find((p) => panelParams(p).threadRef === threadRef) ?? null),
  };
}

export function paneSession(panel: IDockviewPanel): CoreSession | undefined {
  const { sessionId } = panelParams(panel);
  return sessionId ? sessionsState.list.find((s) => s.id === sessionId) : undefined;
}

export function paramsTitle(params: PaneParams): string {
  const entry = paneKindEntry(params);
  if (entry) return entry.kind.title(entry.id);
  const session = params.sessionId ? sessionsState.list.find((s) => s.id === params.sessionId) : undefined;
  if (session) return sessionTitle(session);
  return params.sessionId ? "Conversation" : "New session";
}

export function paneTitle(panel: IDockviewPanel): string {
  return paramsTitle(panelParams(panel));
}

export function paneScopeId(panel: IDockviewPanel): string | null {
  return paneSession(panel)?.scopeId || panelParams(panel).scopeId || null;
}

export function paneCrumb(panel: IDockviewPanel): string | null {
  const scope = paneScopeId(panel);
  if (!scope || scope.startsWith("personal:")) return null;
  const context = contextsState.list.find((c) => c.scopeId === scope);
  return scopeTitle(scope, context?.name ?? null);
}

export function paneIsWorking(panel: IDockviewPanel): boolean {
  const conv = paneViews.get(panel.id)?.conversation;
  if (conv?.state.agent?.state.isStreaming || (conv && conv.state.pendingSend !== null)) return true;
  return Boolean(paneSession(panel)?.working);
}

export function paneAwaitsInput(panel: IDockviewPanel): boolean {
  const session = paneSession(panel);
  return session ? rowIndicators(session, null).awaiting : false;
}

export function paneBackground(panel: IDockviewPanel): RowIndicators["background"] {
  const { sessionId, threadRef } = panelParams(panel);
  return conversationBackground(sessionsState.list, sessionId ?? null, threadRef ?? null);
}

export function paneIsBlank(panel: IDockviewPanel): boolean {
  const params = panelParams(panel);
  if (params.sessionId || paneKindEntry(params)) return false;
  const conv = paneViews.get(panel.id)?.conversation;
  if (!conv) return !params.threadRef;
  const { draft, attachments } = conv.composer.state;
  const idle = !conv.state.sessionId && conv.state.pendingSend === null && !conv.state.agent?.state.messages.length;
  return idle && !draft && !attachments.length;
}

export function besideOf(panel: IDockviewPanel, flipped = false): SplitEdge {
  return besideEdge(panel.group.api.width, panel.group.api.height, flipped);
}

export function addPane(
  params: PaneParams,
  position?: {
    referencePanel: string;
    direction: "left" | "right" | "above" | "below" | "within";
    index?: number;
  },
  size?: { initialWidth?: number; initialHeight?: number },
): IDockviewPanel {
  return canvas.api!.addPanel({
    id: crypto.randomUUID().slice(0, 8),
    component: "pane",
    tabComponent: "pane",
    title: paramsTitle(params),
    params: { ...params },
    ...(position ? { position } : {}),
    ...size,
  });
}

export function closePanels(panels: IDockviewPanel[]): void {
  const api = canvas.api;
  if (!api) return;
  for (const p of panels) api.removePanel(p);
  if (api.panels.length === 0) addPane({});
  persist();
}

export function activatePanel(panel: IDockviewPanel): void {
  if (panel.group.activePanel === panel) panel.group.api.setActive();
  else panel.api.setActive();
}

export function focusPane(paneId: string): void {
  const panel = canvas.api?.getPanel(paneId);
  if (!panel || panel.api.isActive) return;
  preservingFocus(document, () => activatePanel(panel));
}

export function revealPane(panel: IDockviewPanel): void {
  activatePanel(panel);
  const tile = panel.group.element;
  tile.classList.remove("pane-revealed");
  void tile.offsetWidth;
  tile.classList.add("pane-revealed");
}

export function revealExisting(target: PaneTarget, exceptPaneId?: string): boolean {
  const showing = target.existing();
  if (!showing) return false;
  if (showing.id !== exceptPaneId) revealPane(showing);
  return true;
}

export function replacePane(paneId: string, target: PaneTarget): IDockviewPanel | null {
  const api = canvas.api;
  if (!api) return null;
  const showing = target.existing();
  if (showing) {
    revealExisting(target, paneId);
    return showing;
  }
  const panel = api.getPanel(paneId);
  if (!panel) return null;
  const fresh = addPane(target.params, { referencePanel: panel.id, direction: "within" });
  api.removePanel(panel);
  fresh.api.setActive();
  persist();
  return fresh;
}

function roomForAnotherPane(): boolean {
  if ((canvas.api?.panels.length ?? 0) < MAX_PANES) return true;
  canvasToast(`${MAX_PANES} panes is the most one window holds. Close one first`);
  return false;
}

export function splitPane(paneId: string, edge: SplitEdge, params: PaneParams): IDockviewPanel | null {
  const anchor = canvas.api?.getPanel(paneId);
  if (!anchor || !roomForAnotherPane()) return null;
  insetLonePane();
  const wide = edge === "left" || edge === "right";
  const half = Math.floor((wide ? anchor.group.api.width : anchor.group.api.height) / 2);
  const position = { referencePanel: paneId, direction: edgeToDirection(edge) };
  if (half <= 0) return activated(addPane(params, position));
  const fresh = addPane(params, position, wide ? { initialWidth: half } : { initialHeight: half });
  anchor.group.api.setSize(wide ? { width: half } : { height: half });
  return activated(fresh);
}

function insetLonePane(): void {
  const dockEl = canvas.host?.querySelector(".split-dock");
  if (!dockEl || !canvas.host?.classList.contains("single-pane")) return;
  canvas.host.classList.remove("single-pane");
  const box = dockEl.getBoundingClientRect();
  if (box.width > 0) canvas.api?.layout(box.width, box.height);
}

function activated(fresh: IDockviewPanel): IDockviewPanel {
  fresh.api.setActive();
  persist();
  return fresh;
}

export function tabIntoPane(paneId: string, params: PaneParams): IDockviewPanel | null {
  if (!canvas.api || !roomForAnotherPane()) return null;
  return activated(addPane(params, { referencePanel: paneId, direction: "within" }));
}

let toast: HTMLElement | null = null;
let toastTimer: number | null = null;

export function canvasToast(msg: string): void {
  toast?.remove();
  const shown = document.createElement("div");
  shown.className = "split-toast";
  shown.setAttribute("role", "status");
  shown.textContent = msg;
  (canvas.host?.isConnected ? canvas.host : document.body).append(shown);
  toast = shown;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => shown.remove(), 2500);
}
