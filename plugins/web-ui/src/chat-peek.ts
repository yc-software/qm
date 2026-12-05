import { html, nothing, render, type TemplateResult } from "lit";
import { swallow } from "../../chassis/src/errors";
import { fetchTranscript, TAIL_TURNS } from "./core-bridge";
import { isNarration, isUserMessage, type Item } from "./items";
import { marked, plainText } from "./chat-row";
import { termRanges } from "./search-match";
import { appState } from "./shell-state";
import { slackWireToPlain, stripSlackDirectives } from "./slack-text";
import { cachedTranscript, storeTranscript } from "./transcript-cache";

export interface PeekSubject {
  id: string;
  title: string;
  meta: readonly (string | null)[];
  slack: boolean;
  agent: string;
}

export interface PeekFocus {
  query: string;
  seq?: number;
  fallback?: TemplateResult;
}

interface PeekLine {
  seq: number;
  who: string;
  mine: boolean;
  text: string;
}

const PEEK_TEXT_CHARS = 700;
const PEEK_TAIL_LINES = 3;
const loading = new Set<string>();
const failed = new Set<string>();

function speechLines(items: readonly Item[], subject: PeekSubject): PeekLine[] {
  const lines: PeekLine[] = [];
  for (const item of items) {
    const raw = item.hidden ? "" : (item.text?.trim() ?? "");
    if (!raw) continue;
    const text = plainText(subject.slack ? slackWireToPlain(stripSlackDirectives(raw)) : raw);
    if (isUserMessage(item)) {
      const other = item.author && item.author !== appState.me?.user ? item.author : null;
      lines.push({ seq: item.seq, who: other ?? "You", mine: true, text });
    } else if (item.kind === "AgentMessage" && !isNarration(item)) {
      lines.push({ seq: item.seq, who: subject.agent, mine: false, text });
    }
  }
  return lines;
}

function peekLines(subject: PeekSubject, redraw: () => void): PeekLine[] | "loading" | "failed" {
  const page = cachedTranscript(subject.id);
  if (page) return speechLines(page.items, subject);
  if (failed.has(subject.id)) return "failed";
  if (!loading.has(subject.id)) {
    loading.add(subject.id);
    fetchTranscript(subject.id, { tailTurns: TAIL_TURNS })
      .then(
        (fresh) => storeTranscript(subject.id, fresh),
        (error: unknown) => {
          failed.add(subject.id);
          swallow("web-ui: chat peek", error);
        },
      )
      .finally(() => {
        loading.delete(subject.id);
        redraw();
      });
  }
  return "loading";
}

function lineText(text: string, query: string): TemplateResult {
  const first = termRanges(text, query)[0]?.[0] ?? 0;
  const from = first > PEEK_TEXT_CHARS / 2 ? first - PEEK_TEXT_CHARS / 4 : 0;
  const shown = `${from ? "…" : ""}${text.slice(from, from + PEEK_TEXT_CHARS)}`;
  return marked(shown, termRanges(shown, query));
}

function lineTpl(line: PeekLine, focus: PeekFocus | undefined): TemplateResult {
  const match = focus?.seq === line.seq;
  return html`<div class="peek-line ${line.mine ? "mine" : ""} ${match ? "match" : ""}">
    <div class="peek-who"><bdi>${line.who}</bdi></div>
    <div class="peek-text" dir="auto">${lineText(line.text, focus?.query ?? "")}</div>
  </div>`;
}

export function peekTpl(subject: PeekSubject, redraw: () => void, focus?: PeekFocus): TemplateResult {
  const all = peekLines(subject, redraw);
  const at = Array.isArray(all) ? all.findIndex((line) => line.seq === focus?.seq) : -1;
  let body: TemplateResult;
  if (all === "loading")
    body = html`<div class="peek-skeleton" aria-label="Loading preview"><i></i><i></i><i></i></div>`;
  else if (all === "failed") body = html`<div class="peek-empty">Preview unavailable.</div>`;
  else if (!all.length) body = html`<div class="peek-empty">No messages yet.</div>`;
  else {
    const lines = at >= 0 ? all.slice(Math.max(0, at - 2), at + 2) : all.slice(-PEEK_TAIL_LINES);
    body = html`${lines.map((line) => lineTpl(line, focus))}`;
  }
  return html`
    <div class="peek-title" dir="auto">${subject.title}</div>
    <div class="peek-meta">${subject.meta.filter(Boolean).join(" · ")}</div>
    ${
      focus?.fallback && at < 0
        ? html`${focus.fallback}
            <div class="peek-label">Latest in this chat</div>`
        : nothing
    }
    <div class="peek-lines">${body}</div>
  `;
}

const HOVER_INTENT_MS = 450;
const HOVER_SCAN_MS = 70;

let card: HTMLDivElement | null = null;
let timer: number | undefined;
let showing: { anchor: HTMLElement; subject: PeekSubject } | null = null;

function drawCard(): void {
  if (!card) {
    card = document.createElement("div");
    card.className = "chat-peek-card";
    card.setAttribute("role", "tooltip");
    document.body.appendChild(card);
    for (const type of ["pointerdown", "keydown", "wheel", "dragstart"] as const)
      document.addEventListener(type, hidePeek, { capture: true, passive: true });
  }
  if (!showing?.anchor.isConnected) {
    showing = null;
    card.hidden = true;
    return;
  }
  render(peekTpl(showing.subject, drawCard), card);
  card.hidden = false;
  const row = showing.anchor.getBoundingClientRect();
  const edge = showing.anchor.closest(".sidebar")?.getBoundingClientRect().right ?? row.right;
  const top = Math.min(row.top - 6, window.innerHeight - card.offsetHeight - 10);
  card.style.left = `${edge + 8}px`;
  card.style.top = `${Math.max(10, top)}px`;
}

export function peekOnHover(event: PointerEvent, subject: () => PeekSubject | null): void {
  if (event.pointerType !== "mouse" || event.buttons) return;
  const anchor = event.currentTarget as HTMLElement;
  window.clearTimeout(timer);
  timer = window.setTimeout(
    () => {
      const next = anchor.isConnected ? subject() : null;
      showing = next ? { anchor, subject: next } : null;
      drawCard();
    },
    showing ? HOVER_SCAN_MS : HOVER_INTENT_MS,
  );
}

export function leavePeek(): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(hidePeek, HOVER_SCAN_MS * 2);
}

function hidePeek(): void {
  window.clearTimeout(timer);
  if (!showing) return;
  showing = null;
  drawCard();
}
