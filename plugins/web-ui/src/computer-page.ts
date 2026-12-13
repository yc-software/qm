import "@xterm/xterm/css/xterm.css";
import "./tooltip.css";
import "./shell.css";
import "./computer-page.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { html, nothing, render } from "lit";
import { ArrowUpRight } from "lucide";
import { computerSessionId } from "../../chassis/src/computer-link";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { api, ApiError, withBase } from "./core-fetch";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { applyStoredTheme } from "./theme";
import { brandMark, brandName } from "./ui";

type Opened = { processId: string; expiresAt: number };
type Read = { chunk: string; cursor: number; state: "running" | "exited"; expiresAt: number };
type View =
  | { kind: "opening" }
  | { kind: "live"; expiresAt: number }
  | { kind: "ended"; message: string }
  | { kind: "error"; message: string };

const sessionId = computerSessionId(location.pathname.slice(UI_BASE.length).replace(/^\/+/, "").split("/"));
const conversationHref = sessionId ? deepLinkPath(UI_BASE, "chats", sessionId) : `${UI_BASE}/`;
const host = document.getElementById("app")!;
const terminalHost = document.createElement("div");
terminalHost.className = "computer-terminal";

let view: View = { kind: "opening" };
let processId: string | null = null;
let term: Terminal | null = null;
let fit: FitAddon | null = null;
let pending = "";
let sending = false;
let opening = false;
let hidden = false;
let sentSize = "";

const SIGNAL_KEYS = new Set(["\x03", "\x1a", "\x1c"]);
const base = (): string => `/api/sessions/${encodeURIComponent(sessionId ?? "")}/terminal`;
const minutesLeft = (expiresAt: number): number => Math.max(0, Math.round((expiresAt - Date.now()) / 60_000));

function draw(): void {
  const live = view.kind === "live" ? view : null;
  render(
    html`<div class="shared-conversation computer-page">
      <header class="chat-topbar session-topbar">
        <a class="shared-brand" href=${`${UI_BASE}/`} aria-label=${`Open ${brandName()}`}
          >${brandMark()}<span class="brand-name">${brandName()}</span></a
        >
        <div class="session-heading">
          <span class="session-title">Computer</span>
          ${live ? html`<span class="chat-subtitle">Live · ends in ${minutesLeft(live.expiresAt)} min</span>` : nothing}
        </div>
        <div class="topbar-actions">
          ${live ? html`<button class="btn compact" @click=${() => void closeTerminal()}>End session</button>` : nothing}
          ${
            view.kind === "ended"
              ? html`<button class="btn compact" @click=${() => void openTerminal()}>New session</button>`
              : nothing
          }
          <a class="btn compact" href=${conversationHref}>Conversation${icon(ArrowUpRight, 14)}</a>
        </div>
      </header>
      ${
        view.kind === "error"
          ? html`<main class="chat-scroll readonly-scroll">
              <div class="message-stack">
                <div class="empty-state"><p>${view.message}</p></div>
              </div>
            </main>`
          : html`<main class="computer-main">
              <p class="computer-note">
                ${
                  view.kind === "ended"
                    ? view.message
                    : "Your own shell on this conversation's computer. QM keeps working alongside you and isn't told what you do here."
                }
              </p>
              ${terminalHost}
            </main>`
      }
    </div>`,
    host,
  );
}

function sizeOf(): { cols: number; rows: number } {
  fit?.fit();
  return { cols: term?.cols ?? 80, rows: term?.rows ?? 24 };
}

async function flush(): Promise<void> {
  const id = processId;
  if (sending || !pending || !id) return;
  let take = 0;
  while (take < pending.length && !SIGNAL_KEYS.has(pending[take]!)) take++;
  if (take === 0) take = 1;
  const data = pending.slice(0, take);
  pending = pending.slice(take);
  sending = true;
  try {
    await api(`${base()}/${id}/input`, { method: "POST", body: JSON.stringify({ data }) });
  } catch (e) {
    reportHandledError("computer: send input", e);
    if (processId === id) term?.write(`\r\n[input not delivered: ${errMessage(e, "error")}]\r\n`);
  } finally {
    sending = false;
    void flush();
  }
}

async function follow(id: string): Promise<void> {
  let cursor = 0;
  let failing = false;
  while (processId === id) {
    try {
      const read = await api<Read>(`${base()}/${id}?sinceCursor=${cursor}`);
      if (processId !== id) return;
      failing = false;
      if (read.chunk) term?.write(read.chunk);
      cursor = read.cursor;
      if (read.state === "exited" && !read.chunk) return end("This session ended. Start a new one to keep going.");
    } catch (e) {
      if (processId !== id) return;
      if (e instanceof ApiError && [401, 403, 404].includes(e.status)) return end("This session ended or expired.");
      if (!failing) reportHandledError("computer: read output", e);
      failing = true;
      term?.write(`\r\n[reconnecting: ${errMessage(e, "error")}]\r\n`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

function end(message: string): void {
  processId = null;
  pending = "";
  view = { kind: "ended", message };
  draw();
}

async function openTerminal(): Promise<void> {
  if (!sessionId) {
    view = { kind: "error", message: "That link doesn't point to a conversation." };
    return draw();
  }
  if (opening) return;
  opening = true;
  view = { kind: "opening" };
  draw();
  term?.reset();
  try {
    const size = sizeOf();
    const opened = await api<Opened>(base(), { method: "POST", body: JSON.stringify(size) });
    if (hidden) return void endOnHide(opened.processId);
    sentSize = JSON.stringify(size);
    processId = opened.processId;
    view = { kind: "live", expiresAt: opened.expiresAt };
    draw();
    term?.focus();
    void follow(opened.processId);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) reportHandledError("computer: open", e);
    const message =
      e instanceof ApiError && e.status === 404
        ? "You can't open this computer. Only the owner of a private conversation can, on computers that support a terminal."
        : errMessage(e, "Couldn't open the computer.");
    view = { kind: "error", message };
    draw();
  } finally {
    opening = false;
  }
}

function endOnHide(id: string): void {
  fetch(withBase(`${base()}/${id}`), { method: "DELETE", keepalive: true }).catch((e: unknown) =>
    reportHandledError("computer: end session on page hide", e),
  );
}

async function closeTerminal(): Promise<void> {
  const id = processId;
  if (!id) return;
  let message = "Session ended.";
  try {
    await api(`${base()}/${id}`, { method: "DELETE" });
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) {
      reportHandledError("computer: end session", e);
      term?.write(`\r\n[couldn't end the session: ${errMessage(e, "error")}]\r\n`);
      return;
    }
    message = "This session ended or expired.";
  }
  if (processId === id) end(message);
}

function rgb(color: string): string {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function mountTerminal(): void {
  const style = getComputedStyle(terminalHost);
  term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: style.fontFamily,
    scrollback: 5_000,
    theme: { background: rgb(style.backgroundColor), foreground: rgb(style.color), cursor: rgb(style.color) },
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.open(terminalHost);
  term.onData((data) => {
    if (!processId) return;
    pending += data;
    void flush();
  });
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let resizing = Promise.resolve();
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const id = processId;
      const size = JSON.stringify(sizeOf());
      if (!id || size === sentSize) return;
      sentSize = size;
      resizing = resizing
        .then(() => api(`${base()}/${id}/size`, { method: "POST", body: size }))
        .then(
          () => undefined,
          (e: unknown) => {
            if (sentSize === size) sentSize = "";
            reportHandledError("computer: resize", e);
          },
        );
    }, 250);
  }).observe(terminalHost);
  setInterval(() => view.kind === "live" && draw(), 30_000);
  addEventListener("pagehide", () => {
    hidden = true;
    if (processId) endOnHide(processId);
  });
}

applyStoredTheme();
draw();
mountTerminal();
void openTerminal();
