import "./chat-peek.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { swallow } from "../../chassis/src/errors";
import {
  fetchTranscript,
  itemsToMessages,
  messageText,
  CURRENT_AND_PREVIOUS_TURNS,
  type TranscriptPage,
} from "./core-bridge";
import { markedNear, plainText } from "./chat-row";
import { appState } from "./shell-state";
import { slackWireToPlain, stripSlackDirectives } from "./slack-text";
import { collectReactions } from "./slack-view";
import { fromSomeoneElse } from "./speaker-layout";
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
  seqs: readonly number[];
  who: string;
  mine: boolean;
  text: string;
}

interface PeekLoad {
  id: string;
  abort: AbortController;
  status: "loading" | "loaded" | "failed";
  settled: Promise<void>;
}

const PEEK_TEXT_CHARS = 700;
const PEEK_TAIL_LINES = 3;
const pageLines = new WeakMap<TranscriptPage, PeekLine[]>();
let load: PeekLoad | null = null;

function speechLines(page: TranscriptPage, subject: PeekSubject): PeekLine[] {
  const known = pageLines.get(page);
  if (known) return known;
  const messages = itemsToMessages(page.items);
  const reactions = collectReactions(messages, messageText).reactionRows;
  const lines = messages.flatMap((message): PeekLine[] => {
    const row = message as { role: string; entrySeq?: number; entrySeqs?: number[]; speaker?: string };
    const raw = messageText(message).trim();
    if (!raw || "subagentMail" in message || reactions.has(message)) return [];
    const text = plainText(subject.slack ? slackWireToPlain(stripSlackDirectives(raw)) : raw);
    if (row.role === "assistant") return [{ seqs: row.entrySeqs ?? [], who: subject.agent, mine: false, text }];
    if (row.role !== "user") return [];
    const mine = !fromSomeoneElse(message, appState.me?.user);
    return [
      { seqs: row.entrySeq === undefined ? [] : [row.entrySeq], who: mine ? "You" : (row.speaker ?? ""), mine, text },
    ];
  });
  pageLines.set(page, lines);
  return lines;
}

export function stopPeekLoad(): void {
  load?.abort.abort();
  load = null;
}

export function takePeekedPage(id: string): Promise<TranscriptPage | null> | undefined {
  if (load?.id !== id) return undefined;
  const { settled, status } = load;
  load = null;
  return status === "loading" ? settled.then(() => cachedTranscript(id) ?? null) : undefined;
}

function peekLines(subject: PeekSubject, redraw: () => void, rested: boolean): PeekLine[] | "loading" | "failed" {
  if (load && load.id !== subject.id) stopPeekLoad();
  const page = cachedTranscript(subject.id);
  if (page) return speechLines(page, subject);
  if (load?.status === "failed") return "failed";
  if (load?.status === "loading" || !rested) return "loading";
  const abort = new AbortController();
  const settled = fetchTranscript(subject.id, { tailTurns: CURRENT_AND_PREVIOUS_TURNS }, abort.signal).then(
    (fresh) => {
      started.status = "loaded";
      if (!cachedTranscript(subject.id)) storeTranscript(subject.id, fresh);
    },
    (error: unknown) => {
      if (abort.signal.aborted) return;
      started.status = "failed";
      swallow("web-ui: chat peek", error);
    },
  );
  const started: PeekLoad = { id: subject.id, abort, status: "loading", settled };
  load = started;
  void settled.then(() => {
    if (load === started) redraw();
  });
  return "loading";
}

function lineTpl(line: PeekLine, query: string, match: boolean): TemplateResult {
  return html`<div class="peek-line ${line.mine ? "mine" : ""} ${match ? "match" : ""}">
    ${line.who ? html`<div class="peek-who"><bdi>${line.who}</bdi></div>` : nothing}
    <div class="peek-text" dir="auto">${markedNear(line.text, query, PEEK_TEXT_CHARS / 4, PEEK_TEXT_CHARS)}</div>
  </div>`;
}

export function peekTpl(
  subject: PeekSubject,
  redraw: () => void,
  rested: boolean,
  focus: PeekFocus = { query: "" },
): TemplateResult {
  const all = peekLines(subject, redraw, rested);
  const { seq } = focus;
  const at = Array.isArray(all) && seq !== undefined ? all.findIndex((line) => line.seqs.includes(seq)) : -1;
  let body: TemplateResult;
  if (focus.fallback && at < 0) body = focus.fallback;
  else if (all === "loading")
    body = html`<div class="peek-skeleton" aria-label="Loading preview">
      <i class="bone"></i><i class="bone"></i><i class="bone"></i>
    </div>`;
  else if (all === "failed") body = html`<div class="peek-empty">Preview unavailable.</div>`;
  else if (!all.length) body = html`<div class="peek-empty">No messages yet.</div>`;
  else {
    const lines = at >= 0 ? all.slice(Math.max(0, at - 2), at + 2) : all.slice(-PEEK_TAIL_LINES);
    body = html`${lines.map((line) => lineTpl(line, focus.query, line === all[at]))}`;
  }
  return html`
    <div class="peek-title" dir="auto">${subject.title}</div>
    <div class="peek-meta">${subject.meta.filter(Boolean).join(" · ")}</div>
    <div class="peek-lines">${body}</div>
  `;
}

const HOVER_INTENT_MS = 450;
const HOVER_SCAN_MS = 70;

let card: HTMLDivElement | null = null;
let timer: number | undefined;
let hovered: EventTarget | null = null;
let showing: { anchor: HTMLElement; subject: PeekSubject } | null = null;

function mountCard(): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "chat-peek-card";
  el.setAttribute("role", "tooltip");
  el.setAttribute("popover", "manual");
  document.body.appendChild(el);
  for (const type of ["pointerdown", "keydown", "wheel", "dragstart"] as const)
    document.addEventListener(type, hidePeek, { capture: true, passive: true });
  return el;
}

function showCard(next: typeof showing, rested: boolean, keepLoad = false): void {
  if (!next && !showing) return;
  showing?.anchor.removeAttribute("data-chat-peek-anchor");
  showing = next?.anchor.isConnected ? next : null;
  card ??= mountCard();
  if (showing) {
    showing.anchor.setAttribute("data-chat-peek-anchor", "");
    render(
      peekTpl(showing.subject, () => showCard(showing, false), rested),
      card,
    );
  } else if (!keepLoad) stopPeekLoad();
  card.classList.toggle("visible", Boolean(showing));
  card.togglePopover?.(Boolean(showing));
}

export function peekOnHover(event: PointerEvent, subject: () => PeekSubject | null): void {
  if (event.pointerType !== "mouse" || event.buttons || event.currentTarget === hovered) return;
  hovered = event.currentTarget;
  const anchor = event.currentTarget as HTMLElement;
  const show = (rested: boolean): void => {
    const next = anchor.isConnected ? subject() : null;
    showCard(next && { anchor, subject: next }, rested);
  };
  const rest = (): void => show(true);
  window.clearTimeout(timer);
  timer = showing
    ? window.setTimeout(() => {
        show(false);
        timer = window.setTimeout(rest, HOVER_INTENT_MS);
      }, HOVER_SCAN_MS)
    : window.setTimeout(rest, HOVER_INTENT_MS);
}

export function leavePeek(): void {
  hovered = null;
  window.clearTimeout(timer);
  timer = window.setTimeout(hidePeek, HOVER_SCAN_MS * 2);
}

export function hidePeekOfGoneRow(): void {
  if (showing && !showing.anchor.isConnected) hidePeek();
}

function hidePeek(event?: Event): void {
  window.clearTimeout(timer);
  showCard(null, false, event?.type === "pointerdown");
}
