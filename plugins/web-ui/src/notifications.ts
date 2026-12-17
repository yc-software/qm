import { html, nothing, type TemplateResult } from "lit";
import { reportHandledError } from "./browser-errors";
import { api } from "./core-fetch";
import { inDesktopApp } from "./desktop-computer";
import { appState, can } from "./shell-state";
import { brandName } from "./brand-name";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
  seq?: number;
}

const PROMPT_DISMISSED_KEY = "qm.notifications.prompt-dismissed";
const ACTIVE_REPORT_MS = 30_000;

let openConversation: (sessionId: string, seq: number | null) => void = () => {};
let isOpen: (sessionId: string) => boolean = () => false;
const listeners = new Set<() => void>();

const offered = (): boolean => inDesktopApp() && can("notifications");
const canNotify = (): boolean => offered() && !appState.me?.impersonatedBy;

export function onNotificationStateChange(listener: () => void): void {
  listeners.add(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

let lastActiveReport = 0;

function reportActive(): void {
  if (!can("push") || appState.me?.impersonatedBy) return;
  if (document.visibilityState !== "visible" || !document.hasFocus()) return;
  const now = Date.now();
  if (now - lastActiveReport < ACTIVE_REPORT_MS) return;
  lastActiveReport = now;
  api("/api/push/active", { method: "POST" }).catch((error: unknown) =>
    reportHandledError("web:report_push_activity", error),
  );
}

export function startNotifications(
  open: (sessionId: string, seq: number | null) => void,
  opened: (sessionId: string) => boolean,
): void {
  openConversation = open;
  isOpen = opened;
  for (const type of ["pointerdown", "keydown", "wheel", "focus"])
    window.addEventListener(type, reportActive, { capture: true, passive: true });
  document.addEventListener("visibilitychange", reportActive);
  reportActive();
}

async function turnOnNotifications(): Promise<void> {
  await Notification.requestPermission();
  changed();
}

function dismissPrompt(): void {
  localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
  changed();
}

const viewing = (notice: ReplyNotice): boolean =>
  isOpen(notice.sessionId) && document.visibilityState === "visible" && document.hasFocus();

export function showReplyNotice(notice: ReplyNotice): void {
  if (!canNotify() || Notification.permission !== "granted" || viewing(notice)) return;
  const shown = new Notification(notice.title, { body: notice.body, tag: notice.sessionId });
  shown.onclick = () => {
    shown.close();
    window.focus();
    openConversation(notice.sessionId, notice.seq ?? null);
  };
}

export function notificationPrompt(): TemplateResult | typeof nothing {
  if (!canNotify() || Notification.permission !== "default" || localStorage.getItem(PROMPT_DISMISSED_KEY))
    return nothing;
  return html`
    <div class="top-banner notify" role="status">
      <span
        >Get a notification when someone mentions you or ${brandName()} needs you in a conversation you aren't
        viewing.</span
      >
      <button class="top-banner-action" type="button" @click=${() => void turnOnNotifications()}>Turn on</button>
      <button class="top-banner-action" type="button" @click=${dismissPrompt}>Not now</button>
    </div>
  `;
}

const notificationNote = (): string =>
  Notification.permission === "granted"
    ? "On in this app."
    : `Get a notification when someone mentions you or ${brandName()} needs you in a conversation you aren't viewing.`;

export function notificationsSettingsRow(): TemplateResult | typeof nothing {
  if (!offered()) return nothing;
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Notifications</div>
        <div class="settings-row-note">${notificationNote()}</div>
      </div>
      ${
        canNotify() && Notification.permission === "default"
          ? html`<button class="btn settings-row-action" type="button" @click=${() => void turnOnNotifications()}>
              Turn on
            </button>`
          : nothing
      }
    </div>
  `;
}
