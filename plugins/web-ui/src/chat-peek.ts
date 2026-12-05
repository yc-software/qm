import { html, nothing, render, type TemplateResult } from "lit";
import { swallow } from "../../chassis/src/errors";
import { fetchTranscript, TAIL_TURNS } from "./core-bridge";
import { isNarration, isUserMessage, type Item } from "./items";
import { plainText } from "./chat-row";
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

interface PeekLine {
  who: string;
  mine: boolean;
  text: string;
}

const PEEK_TEXT_CHARS = 700;
const loading = new Set<string>();
const failed = new Set<string>();

function latestExchange(items: readonly Item[], subject: PeekSubject): PeekLine[] {
  const lines: PeekLine[] = [];
  for (const item of items) {
    const raw = item.hidden ? "" : (item.text?.trim() ?? "");
    if (!raw) continue;
    const text = plainText(subject.slack ? slackWireToPlain(stripSlackDirectives(raw)) : raw).slice(0, PEEK_TEXT_CHARS);
    if (isUserMessage(item)) {
      const other = item.author && item.author !== appState.me?.user ? item.author : null;
      lines.push({ who: other ?? "You", mine: true, text });
    } else if (item.kind === "AgentMessage" && !isNarration(item)) {
      lines.push({ who: subject.agent, mine: false, text });
    }
  }
  const asked = lines.findLastIndex((line) => line.mine);
  const answered = lines.findLastIndex((line) => !line.mine);
  if (asked === -1) return answered === -1 ? [] : [lines[answered]!];
  return answered > asked ? [lines[asked]!, lines[answered]!] : [lines[asked]!];
}

function peekLines(subject: PeekSubject, redraw: () => void): PeekLine[] | "loading" | "failed" {
  const page = cachedTranscript(subject.id);
  if (page) return latestExchange(page.items, subject);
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

function linesTpl(lines: PeekLine[] | "loading" | "failed"): TemplateResult {
  if (lines === "loading")
    return html`<div class="peek-skeleton" aria-label="Loading preview"><i></i><i></i><i></i></div>`;
  if (lines === "failed") return html`<div class="peek-empty">Preview unavailable.</div>`;
  if (!lines.length) return html`<div class="peek-empty">No messages yet.</div>`;
  return html`${lines.map(
    (line) =>
      html`<div class="peek-line ${line.mine ? "mine" : ""}">
        <div class="peek-who"><bdi>${line.who}</bdi></div>
        <div class="peek-text" dir="auto">${line.text}</div>
      </div>`,
  )}`;
}

export function peekTpl(
  subject: PeekSubject,
  redraw: () => void,
  focus: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  return html`
    <div class="peek-title" dir="auto">${subject.title}</div>
    <div class="peek-meta">${subject.meta.filter(Boolean).join(" · ")}</div>
    ${focus}
    <div class="peek-lines">${linesTpl(peekLines(subject, redraw))}</div>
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
  const top = Math.min(row.top - 12, window.innerHeight - card.offsetHeight - 10);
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

export function hidePeek(): void {
  window.clearTimeout(timer);
  if (!showing) return;
  showing = null;
  drawCard();
}
