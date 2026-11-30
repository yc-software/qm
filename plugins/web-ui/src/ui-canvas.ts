import { html, nothing, render } from "lit";
import { ChevronDown, ChevronUp, Pin, PinOff, X } from "lucide";
import { api, ApiError, withBase, type CoreSession, type SessionStateEvent } from "./core-bridge.ts";
import type { ConvCtx, Conversation } from "./conv-types.ts";
import { appState } from "./shell-state.ts";
import { icon } from "./icons.ts";
import { reportHandledError, sendOrExplain } from "./browser-errors.ts";
import { documentSnapshot } from "./dom-snapshot.ts";
import { errMessage, swallow } from "../../chassis/src/errors.ts";

type Owner = Pick<ConvCtx, "chat" | "composer">;

interface CanvasRecord {
  html: string;
  css: string;
  js: string;
  pinned: boolean;
  rev: number;
}

interface Panel {
  sessionId: string;
  el: HTMLElement;
  head: HTMLElement;
  shadow: ShadowRoot;
  canvas: CanvasRecord | null;
  expanded: boolean;
  owner: Owner;
  script: HTMLScriptElement | null;
  lifetime: AbortController;
  cleanups: Array<() => void>;
}

interface UiCanvasApi {
  sessionId: string;
  rev: number;
  root: ShadowRoot;
  signal: AbortSignal;
  onDispose(fn: () => void): void;
  send(text: string): Promise<boolean>;
}

type ObserveSignal = {
  kind: "observe";
  callId: string;
  selector?: string;
  css?: boolean;
  screenshot?: boolean;
};
type UiSignal = { kind: "canvas" } | ObserveSignal;

declare global {
  interface Window {
    qmUiCanvasTake?: (sessionId: string, rev: number) => UiCanvasApi | undefined;
  }
}

const HIDDEN_TAB_DELAY_MS = 1_500;
const SENT_PREFIX = "[canvas] ";

const loaded = new Map<string, CanvasRecord | null>();
const loading = new Map<string, { dirty: boolean }>();
const mutating = new Map<string, number>();
const panels = new Map<string, Panel>();
const handoff = new Map<string, UiCanvasApi>();
const waiting = new Map<string, Set<Owner>>();
const announced = new Set<string>();

const ALWAYS_ON = "always-on";
const OBSERVE_WINDOW_MS = 30_000;
const MAX_CANVAS_ERRORS = 20;
const canvasErrors: string[] = [];

const canvasScripts = new Map<string, { src: string; label: string }>();

function pushCanvasError(entry: string): void {
  canvasErrors.push(entry);
  canvasErrors.splice(0, canvasErrors.length - MAX_CANVAS_ERRORS);
}

function canvasScript(match: (src: string) => boolean): string | undefined {
  return [...canvasScripts.values()].find((s) => match(s.src))?.label;
}

if (typeof addEventListener === "function") {
  addEventListener("error", (e) => {
    const label = canvasScript((src) => src === e.filename);
    if (label) pushCanvasError(`${label} line ${e.lineno}: ${e.message}`);
  });
  addEventListener("unhandledrejection", (e) => {
    const stack = e.reason instanceof Error ? (e.reason.stack ?? "") : "";
    const label = canvasScript((src) => stack.includes(`${src}:`));
    if (label) pushCanvasError(`${label}: ${errMessage(e.reason)}`);
  });
}

async function fetchCanvas(sessionId: string): Promise<CanvasRecord | null> {
  return (await api<{ canvas: CanvasRecord }>(`/api/ui-canvas/${encodeURIComponent(sessionId)}`)).canvas;
}

function take(sessionId: string, rev: number): UiCanvasApi | undefined {
  const key = `${sessionId}#${rev}`;
  const handed = handoff.get(key);
  handoff.delete(key);
  return handed;
}

function disabled(): boolean {
  return !appState.me || Boolean(appState.me.impersonatedBy);
}

function load(sessionId: string, owner?: Owner): void {
  if (owner) waiting.set(sessionId, (waiting.get(sessionId) ?? new Set()).add(owner));
  const inFlight = loading.get(sessionId);
  if (inFlight) {
    if (!owner) inFlight.dirty = true;
    return;
  }
  const state = { dirty: false };
  loading.set(sessionId, state);
  void fetchCanvas(sessionId)
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) return null;
      reportHandledError("ui_canvas_load", error);
      return undefined;
    })
    .then((canvas) => {
      loading.delete(sessionId);
      if (mutating.has(sessionId)) return;
      if (state.dirty) return load(sessionId);
      if (canvas === undefined) return void waiting.delete(sessionId);
      loaded.set(sessionId, canvas);
      const panel = panels.get(sessionId);
      if (panel && !canvas) disposePanel(panel);
      else if (panel && canvas) applyCanvas(panel, canvas);
      if (!canvas || panel) announced.delete(sessionId);
      for (const o of waiting.get(sessionId) ?? []) o.chat.redraw();
      if (panel) panel.owner.chat.redraw();
      waiting.delete(sessionId);
    });
}

export function uiCanvasPanel(owner: Owner): HTMLElement | typeof nothing {
  const sessionId = owner.chat.state.sessionId;
  for (const panel of panels.values())
    if (panel.owner.chat === owner.chat && panel.sessionId !== sessionId && panel.sessionId !== ALWAYS_ON)
      disposePanel(panel);
  if (disabled()) return nothing;
  mount(ALWAYS_ON, owner);
  if (sessionId) mount(sessionId, owner);
  return nothing;
}

function mount(sessionId: string, owner: Owner): void {
  if (!loaded.has(sessionId)) return load(sessionId, owner);
  const canvas = loaded.get(sessionId);
  if (!canvas) return;
  let panel = panels.get(sessionId);
  if (!panel) {
    panel = createPanel(sessionId, owner);
    applyCanvas(panel, canvas);
  }
  if (sessionId !== ALWAYS_ON || !panel.owner.chat.state.sessionId) panel.owner = owner;
  if (!panel.el.isConnected) document.body.append(panel.el);
}

export function resyncUiCanvas(open: Array<string | null>): void {
  const keep = new Set([ALWAYS_ON, ...panels.keys(), ...open.filter((id): id is string => Boolean(id))]);
  for (const sessionId of loaded.keys()) if (!keep.has(sessionId)) loaded.delete(sessionId);
  for (const sessionId of keep) load(sessionId);
}

export function releaseUiCanvas(conv: Conversation): void {
  for (const panel of panels.values()) if (panel.owner.chat === conv) disposePanel(panel);
}

let dock: HTMLElement | null = null;

function createPanel(sessionId: string, owner: Owner): Panel {
  const el = document.createElement("div");
  el.className = "ui-canvas";
  const head = document.createElement("div");
  head.className = "ui-canvas-head";
  const body = document.createElement("div");
  body.className = "ui-canvas-body";
  el.append(body);
  if (!dock) {
    dock = document.createElement("div");
    dock.className = "ui-canvas-dock";
  }
  if (!dock.isConnected) document.body.append(dock);
  dock.append(head);
  const panel: Panel = {
    sessionId,
    el,
    head,
    shadow: body.attachShadow({ mode: "open", serializable: true } as ShadowRootInit),
    canvas: null,
    expanded: false,
    owner,
    script: null,
    lifetime: new AbortController(),
    cleanups: [],
  };
  panels.set(sessionId, panel);
  return panel;
}

function cleanup(panel: Panel): void {
  panel.lifetime.abort();
  for (const fn of panel.cleanups.splice(0)) {
    try {
      fn();
    } catch (error) {
      swallow("web-ui: ui canvas cleanup", error);
    }
  }
  panel.script?.remove();
  panel.script = null;
  if (panel.canvas) handoff.delete(`${panel.sessionId}#${panel.canvas.rev}`);
}

function disposePanel(panel: Panel): void {
  cleanup(panel);
  panel.el.remove();
  panel.head.remove();
  panels.delete(panel.sessionId);
}

function applyCanvas(panel: Panel, canvas: CanvasRecord): void {
  const previous = panel.canvas;
  if (previous?.rev !== canvas.rev) {
    cleanup(panel);
    panel.lifetime = new AbortController();
    const style = document.createElement("style");
    style.textContent = canvas.css;
    const body = document.createElement("div");
    body.innerHTML = canvas.html;
    panel.shadow.replaceChildren(style, body);
    if (canvas.js.trim()) runScript(panel, canvas);
    panel.expanded = previous !== null || canvas.pinned || announced.has(panel.sessionId);
    announced.delete(panel.sessionId);
  }
  panel.canvas = canvas;
  drawHead(panel);
}

function runScript(panel: Panel, canvas: CanvasRecord): void {
  const signal = panel.lifetime.signal;
  window.qmUiCanvasTake ??= take;
  handoff.set(`${panel.sessionId}#${canvas.rev}`, {
    sessionId: panel.sessionId,
    rev: canvas.rev,
    root: panel.shadow,
    signal,
    onDispose: (fn) => {
      if (signal.aborted) fn();
      else panel.cleanups.push(fn);
    },
    send: (text) => sendFromCanvas(panel, text),
  });
  const label = `canvas ${panel.sessionId} rev ${canvas.rev}`;
  const script = document.createElement("script");
  script.src = withBase(`/api/ui-canvas/${encodeURIComponent(panel.sessionId)}/script.js?rev=${canvas.rev}`);
  script.onerror = () => {
    if (panel.script !== script || signal.aborted) return;
    pushCanvasError(`${label}: script failed to load`);
    reportHandledError("ui_canvas_script", new Error(`canvas script failed to load (rev ${canvas.rev})`));
    load(panel.sessionId);
  };
  canvasScripts.set(panel.sessionId, { src: script.src, label });
  panel.script = script;
  panel.el.append(script);
}

function drawHead(panel: Panel): void {
  const canvas = panel.canvas;
  if (!canvas) return;
  const open = canvas.pinned || panel.expanded;
  panel.el.classList.toggle("collapsed", !open);
  panel.el.classList.toggle("pinned", canvas.pinned);
  render(
    html`<span class="ui-canvas-title" title="Written by the agent. Its code runs in this page with your session."
        >${panel.sessionId === ALWAYS_ON ? "Always-on" : "Canvas"}</span
      >
      <button
        class="icon-btn compact"
        aria-pressed=${canvas.pinned}
        title=${canvas.pinned ? "Unpin canvas" : "Pin canvas open"}
        @click=${() => void update(panel, { pinned: !canvas.pinned })}
      >
        ${icon(canvas.pinned ? PinOff : Pin, 13)}
      </button>
      ${
        canvas.pinned
          ? nothing
          : html`<button
              class="icon-btn compact"
              aria-expanded=${open}
              title=${open ? "Collapse canvas" : "Expand canvas"}
              @click=${() => {
                panel.expanded = !open;
                drawHead(panel);
              }}
            >
              ${icon(open ? ChevronUp : ChevronDown, 13)}
            </button>`
      }
      <button class="icon-btn compact" title="Close canvas" @click=${() => void update(panel, { dismiss: true })}>
        ${icon(X, 13)}
      </button>`,
    panel.head,
  );
}

async function update(panel: Panel, change: { pinned?: boolean; dismiss?: true }): Promise<void> {
  if (change.dismiss) {
    loaded.set(panel.sessionId, null);
    disposePanel(panel);
  } else if (panel.canvas && change.pinned !== undefined) {
    panel.canvas = { ...panel.canvas, pinned: change.pinned };
    loaded.set(panel.sessionId, panel.canvas);
    drawHead(panel);
  }
  const { sessionId, owner } = panel;
  mutating.set(sessionId, (mutating.get(sessionId) ?? 0) + 1);
  await api(`/api/ui-canvas/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    body: JSON.stringify(change),
  })
    .catch((error: unknown) => reportHandledError("ui_canvas_update", error))
    .finally(() => {
      const left = (mutating.get(sessionId) ?? 1) - 1;
      if (left) return void mutating.set(sessionId, left);
      mutating.delete(sessionId);
      waiting.set(sessionId, (waiting.get(sessionId) ?? new Set()).add(owner));
      load(sessionId);
    });
}

async function sendFromCanvas(panel: Panel, text: string): Promise<boolean> {
  const { chat, composer } = panel.owner;
  const agent = chat.state.agent;
  if (panel.lifetime.signal.aborted || !agent || chat.state.sessionId !== panel.sessionId || !text.trim()) return false;
  const message = SENT_PREFIX + text.trim();
  if (agent.state.isStreaming) return (await chat.signalLiveRun("steer", message)).ok;
  if (composer.state.draft || composer.state.attachments.length) return false;
  await composer.sendSuggestedPrompt(message, agent);
  return true;
}

export function handleUiSignal(
  event: SessionStateEvent & { ui?: UiSignal },
  conversations: Conversation[],
  sessions: CoreSession[],
): void {
  if (disabled() || !event.ui) return;
  if (event.ui.kind === "canvas") {
    announced.add(ALWAYS_ON);
    load(ALWAYS_ON);
    const sessionId = event.sessionId;
    if (sessionId && (loaded.has(sessionId) || conversations.some((c) => c.state.sessionId === sessionId))) {
      announced.add(sessionId);
      load(sessionId);
    }
    return;
  }
  void observeOnce(event.ui, conversations, sessions);
}

async function observeOnce(
  signal: ObserveSignal,
  conversations: Conversation[],
  sessions: CoreSession[],
): Promise<void> {
  if (document.visibilityState !== "visible") await new Promise((r) => setTimeout(r, HIDDEN_TAB_DELAY_MS));
  await navigator.locks.request(`qm-observe:${signal.callId}`, { ifAvailable: true }, (lock) =>
    lock
      ? answerObserve(signal, conversations, sessions).then(() => new Promise((r) => setTimeout(r, OBSERVE_WINDOW_MS)))
      : undefined,
  );
}

async function answerObserve(
  signal: ObserveSignal,
  conversations: Conversation[],
  sessions: CoreSession[],
): Promise<void> {
  const snapshot = await buildSnapshot(signal, conversations, sessions).catch((error: unknown) => ({
    error: errMessage(error),
  }));
  const post = (body: unknown) =>
    api(`/api/ui-canvas/observe/${encodeURIComponent(signal.callId)}`, {
      method: "POST",
      body: JSON.stringify({ snapshot: body }),
    });
  await sendOrExplain(
    post,
    snapshot,
    (error) => ({ error: `the snapshot could not be delivered: ${errMessage(error)}` }),
    "ui_observe_deliver",
    (error) => error instanceof ApiError && error.status === 404,
  );
}

async function buildSnapshot(
  signal: ObserveSignal,
  conversations: Conversation[],
  sessions: CoreSession[],
): Promise<Record<string, unknown>> {
  return documentSnapshot(
    {
      html: true,
      ...(signal.selector ? { selector: signal.selector } : {}),
      css: signal.css,
      screenshot: signal.screenshot,
    },
    {
      visibility: document.visibilityState,
      focused: document.hasFocus(),
      view: appState.currentView,
      panes: conversations.map((conv) => {
        const rect = conv.state.host?.getBoundingClientRect();
        return {
          sessionId: conv.state.sessionId,
          threadRef: conv.state.threadRef,
          scopeId: conv.state.scopeId,
          context: conv.state.contextName,
          attached: Boolean(conv.state.host?.isConnected),
          streaming: Boolean(conv.state.agent?.state.isStreaming),
          rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        };
      }),
      canvases: [...panels.values()].map((p) => ({
        sessionId: p.sessionId,
        rev: p.canvas?.rev ?? null,
        pinned: p.canvas?.pinned ?? false,
        attached: p.el.isConnected,
        expanded: p.expanded,
      })),
      canvasErrors: [...canvasErrors],
      sessions,
    },
  );
}
