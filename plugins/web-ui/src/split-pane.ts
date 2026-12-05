import type { GroupPanelPartInitParameters, IContentRenderer } from "dockview-core";
import { contextsState } from "./contexts";
import { createConversation, disposeConversation, ensureDeliveryStream, paneDensity } from "./conversations";
import type { Conversation } from "./conv-types";
import { fetchTranscript, TAIL_TURNS } from "./core-bridge";
import type { DensityTier } from "./density";
import { focusComposerOnPaneClick } from "./pane-focus";
import { paneKindEntry } from "./pane-kinds";
import { openSessionInto, refreshSessions, sessionsReady, sessionsState } from "./sessions";
import { appState } from "./shell-state";
import { canvas, focusPane, paneViews, panelParams, persist, splitState, type PaneParams } from "./split-dock";
import { mountDropZones } from "./split-drag";
import { notifyPanesChanged, refreshHeaders } from "./split-header";

function notePaneSession(paneId: string, sessionId: string | null, threadRef: string | null): void {
  const panel = canvas.api?.getPanel(paneId);
  if (!panel) return;
  const params = panelParams(panel);
  if (params.sessionId || (!sessionId && (!threadRef || threadRef === params.threadRef))) return;
  panel.api.updateParameters({
    ...(sessionId ? { sessionId } : {}),
    ...(threadRef ? { threadRef } : {}),
  });
  persist();
  refreshHeaders();
}

export class PaneContent implements IContentRenderer {
  readonly element: HTMLElement;
  conversation: Conversation | null = null;
  private kindPane: { dispose(): void } | null = null;
  private readonly chatEl: HTMLElement;
  private readonly zonesEl: HTMLElement;
  private readonly resize: ResizeObserver;
  private unmountZones: () => void = () => {};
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
      onState: (paneState) => {
        notePaneSession(this.panelId, paneState.sessionId, paneState.threadRef);
        notifyPanesChanged();
      },
      onExpand: () => {
        const panel = canvas.api?.getPanel(this.panelId);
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
    paneViews.set(this.panelId, this);
    this.resize.observe(this.element);
    this.unmountZones = mountDropZones(this.panelId, this.zonesEl);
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
      conversation.newChat(context ? { scopeId: context.scopeId, name: context.name ?? null } : undefined);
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
      const page = await fetchTranscript(wanted, { tailTurns: TAIL_TURNS }).catch(() => null);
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

  dispose(): void {
    this.disposed = true;
    this.resize.disconnect();
    this.unmountZones();
    paneViews.delete(this.panelId);
    this.kindPane?.dispose();
    this.kindPane = null;
    if (this.conversation) disposeConversation(this.conversation);
  }
}
