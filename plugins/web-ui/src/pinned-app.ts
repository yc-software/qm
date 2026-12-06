import "./pinned-app.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { ExternalLink, History, PinOff, RotateCcw } from "lucide";
import { api, ApiError, startGoogleConnect } from "./core-bridge";
import { appState, replacePanePreservingFocus, switchView } from "./shell";
import { icon } from "./icons";
import { tip } from "./tooltip";
import { waveLoader } from "./ui";
import { renameField } from "./rename-field";
import { errMessage, swallow, swallowAs } from "../../chassis/src/errors";
import { openAppById, saveAppSetting } from "./apps-page";
import { appTitle, type AppView } from "./app-view";
import { appChat, appChatButton, toggleAppChat } from "./app-chat";
import { appGlyph, findPin, onPinsChange, pinsState, refreshPins, unpinApp } from "./app-pins";
import { openProjectIconPicker } from "./project-icon";
import { sendInStartedChat, startPrivateChat } from "./new-chat";

interface Todo {
  id: string;
  title: string;
  prompt: string;
  icon: string;
  source: string;
}

type FramedApp = AppView & { webUrl?: string; permission?: "read" | "write"; manage?: boolean };

const page = {
  target: "calendar",
  app: null as FramedApp | null,
  seed: "calendar" as string | null,
  title: "Calendar",
  customized: false,
  updateAvailable: false,
  noAccess: false,
  loading: false,
  resetting: false,
  renaming: null as string | null,
  pickingIcon: false,
  error: "",
};
let host: HTMLElement | null = null;
let generation = 0;
let chat = { open: false, working: false };

function chatChanged(open: boolean, working: boolean): void {
  chat = { open, working };
  draw();
}

export function pinnedAppTarget(): string {
  return page.target;
}

export function openPinnedApp(target: string, seed: string | null = null): void {
  if (target === page.target) return;
  page.target = target;
  page.seed = seed;
  page.app = null;
  page.noAccess = false;
  page.renaming = null;
  page.error = "";
}

const viewing = () => appState.currentView === "app" || appState.currentView === "calendar";

export function renderPinnedApp(): void {
  if (!viewing() || !appState.mainEl) return;
  if (appState.currentView === "calendar") {
    const calendar = pinsState.pins.find((pin) => pin.seed === "calendar");
    openPinnedApp(calendar?.id ?? "calendar", "calendar");
  }
  host = document.createElement("div");
  host.className = "pane content-wide-page pinned-app-page";
  draw();
  replacePanePreservingFocus(host);
  if (!page.app && !page.noAccess) void load(false);
}

function draw(): void {
  if (!host || !viewing()) return;
  const instead = insteadOfApp();
  const chats = !instead && edits(page.app);
  render(
    html`${headTpl(page.app, !instead, chats)}
      <section class="pinned-app-main">${instead ?? framedTpl(page.app!, chats)}</section>`,
    host,
  );
  host.classList.toggle("full-bleed", !instead);
}

async function load(reset: boolean): Promise<void> {
  const current = ++generation;
  if (!pinsState.loaded) await refreshPins();
  if (current !== generation) return;
  const pin = findPin(page.target);
  page.seed = pin?.seed ?? page.seed;
  page.title = pin?.title ?? (page.seed === "calendar" ? "Calendar" : page.title);
  page.loading = !reset;
  page.resetting = reset;
  page.error = "";
  draw();
  try {
    if (page.seed) {
      const result = await api<{ app: FramedApp; customized?: boolean; updateAvailable?: boolean }>(
        `/api/seeded-apps/${encodeURIComponent(page.seed)}`,
        { method: "POST", body: JSON.stringify(reset ? { reset: true } : {}) },
      );
      if (current !== generation) return;
      page.app = result.app;
      page.customized = result.customized === true;
      page.updateAvailable = result.updateAvailable === true;
      if (pin?.state === "seed_pending") void refreshPins();
    } else {
      const result = await api<{ app: FramedApp }>(`/api/apps/${encodeURIComponent(page.target)}`);
      if (current !== generation) return;
      page.app = result.app;
      page.customized = false;
      page.updateAvailable = false;
    }
  } catch (cause) {
    if (current !== generation) return;
    if (cause instanceof ApiError && cause.status === 404 && !page.seed) page.noAccess = true;
    else page.error = errMessage(cause, `Couldn't open ${page.title}.`);
  } finally {
    if (current === generation) {
      page.loading = false;
      page.resetting = false;
      draw();
    }
  }
}

async function restore(app: FramedApp): Promise<void> {
  try {
    const result = await api<{ app: AppView }>(`/api/apps/${encodeURIComponent(app.id)}/restore`, { method: "POST" });
    page.app = { ...app, ...result.app };
    void refreshPins();
  } catch (cause) {
    page.error = errMessage(cause, `Couldn't restore ${page.title}.`);
  }
  draw();
}

async function unpinCurrent(): Promise<void> {
  try {
    await unpinApp(findPin(page.target)?.id ?? page.target);
  } catch (cause) {
    page.error = errMessage(cause, "Couldn't unpin this app.");
  }
  draw();
}

async function connectGoogle(): Promise<void> {
  try {
    await startGoogleConnect();
  } catch (cause) {
    page.error = errMessage(cause, "Couldn't start connecting Google.");
    draw();
  }
}

function frameSrc(app: FramedApp): string {
  const url = new URL(app.webUrl ?? `/d/${encodeURIComponent(app.name ?? app.id)}/`, location.href);
  url.searchParams.set("theme", document.documentElement.classList.contains("dark") ? "dark" : "light");
  return url.href;
}

function manageApp(app: FramedApp): void {
  openAppById(app.id);
  switchView("apps");
}

function confirmReset(): void {
  if (confirm(`Go back to QM's ${page.title} app? Your changes stay in its version history.`)) void load(true);
}

function confirmUpdate(): void {
  if (
    confirm(
      `Replace your customized ${page.title} app with QM's latest version? Your changes stay in its version history.`,
    )
  )
    void load(true);
}

const owns = (app: FramedApp | null): boolean => app?.permission === "write";
const edits = (app: FramedApp | null): boolean => app?.manage === true;

function follow(saved: FramedApp | undefined): void {
  if (!saved || page.app?.id !== saved.id) return;
  const { permission, manage, webUrl } = page.app;
  page.app = { ...(permission ? { permission } : {}), manage, ...(webUrl ? { webUrl } : {}), ...saved };
  page.title = appTitle(page.app);
}

async function saveApp(app: FramedApp, setting: string, body: object, failed: string): Promise<string | null> {
  try {
    follow(await saveAppSetting(app.id, setting, body));
    return null;
  } catch (cause) {
    swallow(`save app ${setting}`, cause);
    return errMessage(cause, failed);
  }
}

async function rename(app: FramedApp): Promise<void> {
  if (page.renaming === null) return;
  const displayName = page.renaming.trim();
  page.renaming = null;
  if (displayName !== appTitle(app)) {
    const error = await saveApp(app, "display-name", { displayName }, "Couldn't rename this app.");
    if (page.app?.id === app.id) page.error = error ?? "";
  }
  draw();
}

function beginRename(app: FramedApp): void {
  page.renaming = appTitle(app);
  draw();
  const input = host?.querySelector<HTMLInputElement>(".pinned-app-identity input");
  input?.focus();
  input?.select();
}

function changeIcon(event: Event, app: FramedApp): void {
  openProjectIconPicker({
    anchor: event.currentTarget as HTMLElement,
    current: app.icon,
    onPick: async (chosen) => {
      const error = await saveApp(app, "icon", { icon: chosen }, "Couldn't change this app's icon.");
      draw();
      return error;
    },
    onClose: () => {
      page.pickingIcon = false;
      draw();
    },
  });
  page.pickingIcon = true;
  draw();
}

function identityTpl(app: FramedApp | null): TemplateResult {
  const title = app ? appTitle(app) : page.title;
  const glyph = appGlyph(app?.icon, page.seed);
  if (!app || !edits(app))
    return html`<h1 class="pane-title pinned-app-identity" dir="auto">
      <span class="pinned-app-glyph">${glyph}</span><span>${title}</span>
    </h1>`;
  return html`<h1 class="pane-title pinned-app-identity" dir="auto">
    <button
      class="icon-btn subtle compact"
      type="button"
      aria-label="Change icon"
      ${tip("Change icon")}
      @click=${(event: Event) => changeIcon(event, app)}
    >
      ${glyph}
    </button>
    ${
      page.renaming === null
        ? html`<button class="pinned-app-title" type="button" ${tip("Rename")} @click=${() => beginRename(app)}>
            ${title}
          </button>`
        : renameField({
            label: "Rename app",
            value: page.renaming,
            input: (value) => {
              page.renaming = value;
            },
            commit: () => void rename(app),
            cancel: () => {
              page.renaming = null;
              draw();
            },
          })
    }
  </h1>`;
}

function action(label: string, glyph: TemplateResult, run: () => void): TemplateResult {
  return html`<button class="icon-btn subtle compact" type="button" aria-label=${label} ${tip(label)} @click=${run}>
    ${glyph}
  </button>`;
}

function headTpl(app: FramedApp | null, framed: boolean, chats: boolean): TemplateResult {
  const pinned = Boolean(findPin(page.target));
  return html`<div
    class="pane-head ${page.resetting || page.pickingIcon ? "held" : ""}"
    role=${framed ? "toolbar" : nothing}
    aria-label=${framed ? "App controls" : nothing}
  >
    ${identityTpl(app)}
    <div class="pane-head-actions">
      ${page.resetting ? waveLoader({ width: 13, height: 16, label: "Resetting", cls: "pinned-app-loader" }) : nothing}
      ${
        app?.webUrl && app.status !== "archived"
          ? html`<a
              class="icon-btn subtle compact"
              href=${app.webUrl}
              target="_blank"
              rel="noreferrer"
              aria-label="Open app"
              ${tip("Open app")}
              >${icon(ExternalLink, 15)}</a
            >`
          : nothing
      }
      ${
        app && owns(app)
          ? html`${action("Versions", icon(History, 15), () => manageApp(app))}
            ${page.customized && !page.resetting ? action("Reset", icon(RotateCcw, 15), confirmReset) : nothing}`
          : nothing
      }
      ${
        chats
          ? appChatButton({
              cls: "icon-btn subtle compact",
              open: chat.open,
              working: chat.working,
              press: () => toggleAppChat(host!),
            })
          : nothing
      }
      ${pinned ? action("Unpin", icon(PinOff, 15), () => void unpinCurrent()) : nothing}
    </div>
  </div>`;
}

function notice(text: string, action?: TemplateResult): TemplateResult {
  return html`<div class="inbox-notice pinned-app-notice" role="status"><span>${text}</span>${action ?? nothing}</div>`;
}

function insteadOfApp(): TemplateResult | null {
  const app = page.app;
  if (page.loading)
    return html`<div class="pinned-app-status">
      ${waveLoader({ width: 13, height: 16, label: `Opening ${page.title}`, cls: "pinned-app-loader" })}
      <span>Opening ${page.title}…</span>
    </div>`;
  if (page.noAccess)
    return notice(
      "You no longer have access to this app. Ask its owner to share it again.",
      findPin(page.target)
        ? html`<button class="btn" type="button" @click=${() => void unpinCurrent()}>Unpin</button>`
        : undefined,
    );
  if (!app)
    return html`<div class="inbox-notice pinned-app-notice" role="alert">
      <span>${page.error}</span>
      <button class="btn" type="button" @click=${() => void load(false)}>Retry</button>
    </div>`;
  if (app.status === "archived")
    return owns(app)
      ? notice(
          `${app.displayName ?? page.title} is archived.`,
          html`<button class="btn" type="button" @click=${() => void restore(app)}>Restore</button>`,
        )
      : notice("Its owner archived this app.");
  const pin = findPin(page.target);
  if (pin && !pin.embeddable && !page.seed)
    return notice(
      "This app can't be shown inside QM.",
      app.webUrl
        ? html`<a class="btn" href=${app.webUrl} target="_blank" rel="noreferrer"
            >${icon(ExternalLink, 14)}<span>Open app</span></a
          >`
        : undefined,
    );
  return null;
}

function framedTpl(app: FramedApp, chats: boolean): TemplateResult {
  return html`${page.error ? notice(page.error) : nothing}
    ${
      page.updateAvailable
        ? notice(
            `QM has a newer ${page.title} app. Yours is customized, so it hasn't changed.`,
            html`<button class="btn" type="button" ?disabled=${page.resetting} @click=${confirmUpdate}>Update</button>`,
          )
        : nothing
    }
    <div class="pinned-app-stage">
      ${chats ? appChat(app, checkFrame, chatChanged) : nothing}
      <iframe class="pinned-app-frame" src=${frameSrc(app)} title=${`${appTitle(app)} app`}></iframe>
    </div>`;
}

let frameChecks = Promise.resolve();

function checkFrame(): void {
  frameChecks = frameChecks.then(reloadChangedFrame).catch(swallowAs("web-ui: pinned app served check", undefined));
}

async function reloadChangedFrame(): Promise<void> {
  const frame = host?.querySelector<HTMLIFrameElement>(".pinned-app-frame");
  if (!frame || !page.app) return;
  const { app } = await api<{ app: { served?: unknown } }>(`/api/apps/${encodeURIComponent(page.app.id)}`);
  if (!frame.isConnected) return;
  const served = JSON.stringify(app.served ?? null);
  if (frame.dataset.served !== undefined && frame.dataset.served !== served) reloadFrame(frame);
  frame.dataset.served = served;
}

function reloadFrame(frame: HTMLIFrameElement): void {
  try {
    frame.contentWindow!.location.reload();
  } catch {
    frame.contentWindow!.location.replace(frame.src);
  }
}

onPinsChange(() => {
  follow(findPin(page.target)?.app);
  draw();
});

let todos: Todo[] = [];

async function sendTodos(frame: HTMLIFrameElement): Promise<void> {
  const { src } = frame;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const result = await api<{ todos: Todo[]; pending: boolean }>(`/api/todos?timezone=${encodeURIComponent(timezone)}`);
  if (!frame.isConnected || frame.src !== src || page.seed !== "todos") return;
  todos = result.todos;
  frame.contentWindow?.postMessage({ type: "qm:todos", ...result }, new URL(src).origin);
}

async function closeTodo(frame: HTMLIFrameElement, id: string, status: unknown): Promise<void> {
  try {
    await api(`/api/todos/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ status }) });
  } finally {
    await sendTodos(frame);
  }
}

async function openTodo(id: string): Promise<void> {
  const todo = todos.find((candidate) => candidate.id === id);
  if (todo) await sendInStartedChat(await startPrivateChat(), todo.prompt);
}

const todosFailed =
  (message: string) =>
  (cause: unknown): void => {
    page.error = errMessage(cause, message);
    draw();
  };

window.addEventListener("message", (event: MessageEvent) => {
  const frame = host?.querySelector<HTMLIFrameElement>(".pinned-app-frame");
  if (!frame || event.source !== frame.contentWindow || !owns(page.app)) return;
  const data = event.data as { type?: unknown; connector?: unknown; id?: unknown; status?: unknown } | null;
  if (data?.type === "qm:connect" && data.connector === "google") void connectGoogle();
  if (page.seed !== "todos") return;
  if (data?.type === "qm:todos") void sendTodos(frame).catch(todosFailed("Couldn't load your to-dos."));
  if (data?.type === "qm:todo-open" && typeof data.id === "string")
    void openTodo(data.id).catch(todosFailed("Couldn't start a chat for this to-do."));
  if (data?.type === "qm:todo-close" && typeof data.id === "string")
    void closeTodo(frame, data.id, data.status).catch(todosFailed("Couldn't update this to-do."));
});
