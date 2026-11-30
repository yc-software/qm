import "./pinned-app.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { ExternalLink, History, PinOff, RotateCcw } from "lucide";
import { api, ApiError } from "./core-bridge";
import { appState, replacePanePreservingFocus, switchView } from "./shell";
import { icon } from "./icons";
import { waveLoader } from "./ui";
import { errMessage, swallowAs } from "../../chassis/src/errors";
import { openAppById } from "./apps-page";
import type { AppView } from "./app-view";
import { appChat } from "./app-chat";
import { findPin, onPinsChange, pinnedAppsEnabled, pinsState, refreshPins, unpinApp } from "./app-pins";

type FramedApp = AppView & { webUrl?: string; permission?: "read" | "write" };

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
  error: "",
};
let host: HTMLElement | null = null;
let generation = 0;

export function pinnedAppTarget(): string {
  return page.target;
}

export function openPinnedApp(target: string, seed: string | null = null): void {
  if (target === page.target) return;
  page.target = target;
  page.seed = seed;
  page.app = null;
  page.noAccess = false;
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
  render(pageTpl(), host);
}

async function load(reset: boolean): Promise<void> {
  const current = ++generation;
  if (pinnedAppsEnabled() && !pinsState.loaded) await refreshPins();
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
    const result = await api<{ authorizeUrl?: string }>("/api/connectors/google/start", {
      method: "POST",
      body: JSON.stringify({ returnTo: location.pathname }),
    });
    if (!result.authorizeUrl) throw new Error("Google didn't return a sign-in page.");
    location.href = result.authorizeUrl;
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

function headTpl(app: FramedApp | null): TemplateResult {
  const pinned = pinnedAppsEnabled() && Boolean(findPin(page.target));
  return html`<div class="pane-head">
    <h1 class="pane-title" dir="auto">${app?.displayName ?? page.title}</h1>
    <div class="pane-head-actions">
      ${page.resetting ? waveLoader({ width: 13, height: 16, label: "Resetting", cls: "pinned-app-loader" }) : nothing}
      ${
        app?.webUrl && app.status !== "archived"
          ? html`<a class="btn" href=${app.webUrl} target="_blank" rel="noreferrer"
              >${icon(ExternalLink, 14)}<span>Open app</span></a
            >`
          : nothing
      }
      ${
        owns(app)
          ? html`<button class="btn" type="button" @click=${() => manageApp(app!)}>
                ${icon(History, 14)}<span>Versions</span>
              </button>
              ${
                page.customized
                  ? html`<button class="btn" type="button" ?disabled=${page.resetting} @click=${confirmReset}>
                      ${icon(RotateCcw, 14)}<span>Reset</span>
                    </button>`
                  : nothing
              }`
          : nothing
      }
      ${
        pinned
          ? html`<button class="btn" type="button" @click=${() => void unpinCurrent()}>
              ${icon(PinOff, 14)}<span>Unpin</span>
            </button>`
          : nothing
      }
    </div>
  </div>`;
}

function notice(text: string, action?: TemplateResult): TemplateResult {
  return html`<div class="inbox-notice pinned-app-notice" role="status"><span>${text}</span>${action ?? nothing}</div>`;
}

function bodyTpl(): TemplateResult {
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
  return html`${page.error ? notice(page.error) : nothing}${
      page.updateAvailable
        ? notice(
            `QM has a newer ${page.title} app. Yours is customized, so it hasn't changed.`,
            html`<button class="btn" type="button" ?disabled=${page.resetting} @click=${confirmUpdate}>Update</button>`,
          )
        : nothing
    }
    ${owns(app) && pinnedAppsEnabled() ? appChat(app, checkFrame) : nothing}
    <iframe class="pinned-app-frame" src=${frameSrc(app)} title=${`${app.displayName ?? page.title} app`}></iframe>`;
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

function pageTpl(): TemplateResult {
  return html`${headTpl(page.app)}
    <section class="pinned-app-main">${bodyTpl()}</section>`;
}

onPinsChange(draw);

window.addEventListener("message", (event: MessageEvent) => {
  const frame = host?.querySelector<HTMLIFrameElement>(".pinned-app-frame");
  if (!frame || event.source !== frame.contentWindow || !owns(page.app)) return;
  const data = event.data as { type?: unknown; connector?: unknown } | null;
  if (data?.type === "qm:connect" && data.connector === "google") void connectGoogle();
});
