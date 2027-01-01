import { createChatSurface } from "./chat";
import { createComposerSurface, type ComposerOptions } from "./composer";
import { imeComposing } from "./composer-input";
import { densityTierFor, type DensityTier } from "./density";
import { reportHandledError } from "./browser-errors";
import { fetchSessionRow, reloadChatPref, subscribeDeliveries } from "./core-bridge";
import { api } from "./core-fetch";
import { handleDesktopSignal } from "./desktop-computer";
import { applySessionState } from "./session-list";
import { onChatMembersChange, refreshChatMembers } from "./members";
import {
  openSessionInto,
  refreshOpenTrees,
  refreshSessions,
  refreshSessionsFor,
  refreshTreesFor,
  renderList,
  scheduleSessionsRefresh,
  sessionsState,
} from "./sessions";
import { appState } from "./shell-state";
import { clearTranscriptCache, refreshCachedTranscript } from "./transcript-cache";
import { showReplyNotice } from "./notifications";
import { handleUiSignal, releaseUiCanvas, resyncUiCanvas } from "./ui-canvas";
import type { Conversation, ConvCtx, ConvHost } from "./conv-types";

const live = new Set<Conversation>();
onChatMembersChange((left) => {
  if (left) {
    if (main?.state.sessionId === left) main.newChat();
    void refreshSessions();
  }
  for (const conv of live) conv.redraw();
});
let main: Conversation | null = null;

export function createConversation(host: ConvHost, composerOptions?: ComposerOptions): Conversation {
  const ctx = { ...host } as ConvCtx;
  ctx.chat = createChatSurface(ctx);
  ctx.composer = createComposerSurface(ctx, composerOptions);
  const conv = ctx.chat as Conversation;
  conv.composer = ctx.composer;
  live.add(conv);
  return conv;
}

export function openThreadPane(
  threadRef: string,
  host: Pick<ConvHost, "container" | "visible" | "inbox" | "onState" | "onToolFinished">,
  composerOptions?: ComposerOptions,
  contextName: string | null = null,
): Conversation {
  const conv = createConversation(
    {
      pane: true,
      ownsUrl: false,
      outsideChats: true,
      claimContainer: host.container,
      density: () => "full",
      onDensityChange: () => {},
      ensureDeliveryStream,
      ...host,
    },
    composerOptions,
  );
  const mount = async (): Promise<void> => {
    const current = conv.mountLoadingPane();
    try {
      const session = await fetchSessionRow({ threadRef });
      if (!live.has(conv) || !current()) return;
      if (session) await openSessionInto(conv, session, undefined, undefined, false);
      else conv.mountContinuable(threadRef, null, null, [], contextName);
    } catch (cause) {
      if (!live.has(conv) || !current()) return;
      reportHandledError("web:thread_pane_open", cause);
      conv.mountLoadError(() => void mount());
    }
  };
  void mount();
  return conv;
}

export function approveFromPage(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.repeat || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
  if (event.shiftKey || event.altKey || imeComposing(event)) return;
  const target = event.target as Element | null;
  if (
    target?.closest?.(
      "input, textarea, select, [contenteditable]:not([contenteditable='false']), dialog, [role='dialog']",
    )
  )
    return;
  const pane = target?.closest?.(".custom-chat");
  const approvals = [...live]
    .filter((conv) => !pane || conv.state.host === pane)
    .map((conv) => conv.composer.keyboardApproval())
    .filter((approve) => approve !== null);
  if (approvals.length !== 1) return;
  event.preventDefault();
  approvals[0]!();
}

export function escapePane(event: KeyboardEvent, conv: Conversation | null, dismiss: () => void): void {
  if (event.isComposing || event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  if (conv?.composer.closeMenus()) conv.drawActiveChat();
  else dismiss();
}

export function disposeConversation(conv: Conversation): void {
  live.delete(conv);
  releaseUiCanvas(conv);
  if (main === conv) main = null;
  conv.composer.dispose();
  conv.dispose();
}

export function allConversations(): Conversation[] {
  return [...live];
}

export function conversationsBusy(): boolean {
  for (const { state, composer } of live) {
    if (state.agent?.state.isStreaming || state.pendingSend !== null) return true;
    if (composer.state.draft.trim() || composer.state.attachments.length > 0) return true;
  }
  return false;
}

export function isLiveConversation(conv: Conversation): boolean {
  return live.has(conv);
}

export function mainConversation(): Conversation {
  main ??= createConversation({
    pane: false,
    ownsUrl: true,
    container: () => appState.mainEl,
    claimContainer: () => {
      exitCanvas();
      return appState.mainEl;
    },
    visible: () => appState.currentView === "chats",
    density: () => "full" as DensityTier,
    onDensityChange: () => {},
    ensureDeliveryStream,
  });
  return main;
}

export function paneDensity(el: HTMLElement): DensityTier | null {
  const r = el.getBoundingClientRect();
  const width = r.width || el.clientWidth;
  const height = r.height || el.clientHeight;
  return width > 0 && height > 0 ? densityTierFor(width, height) : null;
}

let exitCanvas: () => void = () => {};

export function onExitCanvas(fn: () => void): void {
  exitCanvas = fn;
}

let inboxItemHandler: ((event: { loopId: string; itemId: string; op: string }) => void) | null = null;

export function onInboxItemEvent(fn: (event: { loopId: string; itemId: string; op: string }) => void): void {
  inboxItemHandler = fn;
}

let inboxResyncHandler: (() => void) | null = null;

export function onInboxResync(fn: () => void): void {
  inboxResyncHandler = fn;
}

let deliveryStreamOpen = false;

function refreshCachedThread(threadRef: string): void {
  const id = sessionsState.list.find((session) => session.threadRef === threadRef)?.id;
  if (id && ![...live].some((conv) => conv.state.sessionId === id)) refreshCachedTranscript(id);
}

export function ensureDeliveryStream(): void {
  if (deliveryStreamOpen) return;
  deliveryStreamOpen = true;
  subscribeDeliveries(
    (threadRef) => {
      refreshCachedThread(threadRef);
      refreshSessionsFor(threadRef);
      refreshTreesFor(threadRef);
      for (const conv of live) conv.onDelivery(threadRef);
    },
    (event) => {
      if (event.state === "notify") {
        if (event.notice) showReplyNotice(event.notice);
        return;
      }
      const ui = event.ui as
        { kind?: string; key?: string; callId?: string; stop?: boolean; list?: boolean } | undefined;
      if (event.state === "ui" && ui?.kind === "desktop")
        return handleDesktopSignal(ui, (path, body) => api(path, { method: "POST", body: JSON.stringify(body) }));
      if (event.state === "ui" && ui?.kind === "ui-state") {
        window.dispatchEvent(new CustomEvent("ui-state-changed", { detail: ui.key }));
        return reloadChatPref(ui.key);
      }
      if (event.state === "ui") {
        handleUiSignal(event as Parameters<typeof handleUiSignal>[0], [...live], sessionsState.list);
        return;
      }
      if (event.state === "metadata") {
        refreshChatMembers(event.sessionId);
        scheduleSessionsRefresh();
        refreshTreesFor(event.threadRef);
        refreshCachedThread(event.threadRef);
        for (const conv of live) conv.onDelivery(event.threadRef);
        return;
      }
      refreshCachedThread(event.threadRef);
      const { list, matched } = applySessionState(sessionsState.list, { ...event, state: event.state });
      if (matched) {
        sessionsState.list = list;
        renderList();
        const parentId = list.find((session) => session.threadRef === event.threadRef)?.parentSessionId;
        if (event.state === "idle" || parentId) scheduleSessionsRefresh();
        if (parentId) for (const conv of live) if (conv.state.sessionId === parentId) conv.redraw();
        refreshTreesFor(event.threadRef);
      } else {
        refreshSessionsFor(event.threadRef);
        refreshTreesFor(event.threadRef);
      }
      if (event.state === "working") for (const conv of live) conv.resumeIfIdle();
      else for (const conv of live) conv.onDelivery(event.threadRef);
    },
    () => {
      const openIds = [...live].flatMap((conv) => (conv.state.sessionId ? [conv.state.sessionId] : []));
      clearTranscriptCache();
      void refreshSessions({ silent: true });
      refreshOpenTrees();
      resyncUiCanvas(openIds);
      catchUpAll();
    },
    (event) => inboxItemHandler?.(event),
    () => inboxResyncHandler?.(),
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") catchUpAll();
  });
  window.addEventListener("focus", catchUpAll);
  window.addEventListener("online", catchUpAll);
}

function catchUpAll(): void {
  for (const conv of live) conv.catchUp();
}
