import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ArrowUp, Copy, Pencil, Search, Trash2 } from "lucide";
import "./memory.css";
import { api } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listBackLink, listGroupsTpl, listRowsTpl } from "./list-page";
import { appState, replacePanePreservingFocus } from "./shell";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { tip } from "./tooltip";
import { brandName, copyText, relTime, workingWave } from "./ui";

interface Fact {
  id: string;
  text: string;
  updatedAt: number;
}

type PageKind = "profile" | "topic" | "area" | "person";

interface Page {
  id: string;
  kind: PageKind;
  title: string;
  summary: string;
  updatedAt: number;
  facts: Fact[];
}

interface Notebook {
  editable: boolean;
  pages: Page[];
  unfiled: Fact[];
  undo?: unknown[];
  explanation?: string;
}

export interface MemoryPlace {
  scope: string | null;
  name: string;
  title: string;
  path: string;
  host: () => HTMLElement | null;
  back?: { label: string; run: () => void };
}

interface Outcome {
  text: string;
  detail?: { label: string; text: string; open: boolean };
  undo?: unknown[];
  failed?: boolean;
}

const UNFILED = "unfiled";
const KINDS: PageKind[] = ["profile", "topic", "area", "person"];
const DAY_MS = 86_400_000;

let place: MemoryPlace | null = null;
let notebook: Notebook | null = null;
let openId: string | null = null;
let pendingId: string | null = null;
let search = "";
let notice = "";
let draft = "";
let busy = "";
let organizing = false;
let outcome: Outcome | null = null;
let personalHost: HTMLElement | null = null;

export function resetMemoryState(): void {
  place = null;
  notebook = null;
  openId = null;
  pendingId = null;
  search = "";
  notice = "";
  draft = "";
  busy = "";
  organizing = false;
  outcome = null;
  personalHost = null;
}

export function openMemoryPageById(id: string): void {
  pendingId = id;
}

const personalPlace: MemoryPlace = {
  scope: null,
  get name() {
    return brandName();
  },
  title: "Memory",
  path: deepLinkPath(UI_BASE, "memory", null),
  host() {
    if (appState.currentView !== "memory" || !appState.mainEl) return null;
    if (!personalHost?.isConnected) {
      personalHost = document.createElement("div");
      replacePanePreservingFocus(personalHost);
    }
    personalHost.className = `pane bot-pane-chat${scopedSession.active ? " scoped-view" : ""}`;
    return personalHost;
  },
};

const pagePath = (id: string | null): string => (id ? `${place!.path}/${encodeURIComponent(id)}` : place!.path);

export function memoryPageUnder(path: string): string | null {
  const rest = location.pathname.startsWith(`${path}/`) ? location.pathname.slice(path.length + 1) : "";
  return rest ? decodeURIComponent(rest) : null;
}

const pageInUrl = (): string | null => (place ? memoryPageUnder(place.path) : null);

function unfiledPage(book: Notebook): Page | null {
  if (!book.unfiled.length) return null;
  return {
    id: UNFILED,
    kind: "topic",
    title: "Unfiled facts",
    summary: "",
    updatedAt: Math.max(...book.unfiled.map((fact) => fact.updatedAt)),
    facts: book.unfiled,
  };
}

function shownPage(): Page | null {
  if (!notebook || !openId) return null;
  return openId === UNFILED ? unfiledPage(notebook) : (notebook.pages.find((page) => page.id === openId) ?? null);
}

function show(id: string | null, push: boolean): void {
  openId = id;
  if (!shownPage()) openId = null;
  if (!place?.host()) return;
  const next = pagePath(openId);
  if (location.pathname !== next) {
    if (push) history.pushState(null, "", next);
    else history.replaceState(null, "", next);
  }
  draw();
}

const query = (): string => (place?.scope ? `?scope=${encodeURIComponent(place.scope)}` : "");

async function load(at: MemoryPlace): Promise<void> {
  try {
    const loaded = await api<Notebook>(`/api/memory/pages${query()}`);
    if (place !== at) return;
    notebook = loaded;
    notice = "";
  } catch (e) {
    if (place !== at) return;
    notice = errMessage(e, "Failed to load memory.");
  }
  show(pendingId ?? openId, false);
  pendingId = null;
}

export async function showMemory(at: MemoryPlace): Promise<void> {
  if (place?.scope !== at.scope) {
    const wanted = pendingId;
    resetMemoryState();
    pendingId = wanted;
  }
  place = at;
  openId = null;
  pendingId ??= pageInUrl();
  draw();
  await load(at);
}

export function renderMemory(): Promise<void> {
  return showMemory(personalPlace);
}

export function routeMemoryHistory(): void {
  show(pageInUrl(), false);
}

async function send(path: string, body: Record<string, unknown>): Promise<Notebook> {
  return api<Notebook>(`/api/memory/pages${path}`, {
    method: "POST",
    body: JSON.stringify({ ...(place?.scope ? { scope: place.scope } : {}), ...body }),
  });
}

async function change(label: string, run: () => Promise<Outcome>): Promise<void> {
  const at = place;
  busy = label;
  outcome = null;
  draw();
  let next: Outcome;
  try {
    next = await run();
  } catch (e) {
    next = { text: errMessage(e, "That didn't work. Nothing was changed."), failed: true };
  }
  if (place !== at) return;
  busy = "";
  organizing = false;
  outcome = next;
  show(openId, false);
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

function instruct(): void {
  const instruction = draft.trim();
  if (!instruction || busy) return;
  void change("Working through memory…", async () => {
    notebook = await send("/instruct", { instruction, ...(openId && openId !== UNFILED ? { pageId: openId } : {}) });
    const text = notebook.explanation ?? "";
    if (!notebook.undo?.length)
      return { text: "No changes were made.", ...(text ? { detail: { label: "See why", text, open: false } } : {}) };
    draft = "";
    return {
      text: "Memory updated.",
      undo: notebook.undo,
      ...(text ? { detail: { label: "See what changed", text, open: false } } : {}),
    };
  });
}

function apply(changes: unknown[], done: string, undoable = true): void {
  if (busy) return;
  void change("Saving…", async () => {
    notebook = await send("", { changes });
    return { text: done, ...(undoable && notebook.undo?.length ? { undo: notebook.undo } : {}) };
  });
}

function organize(): void {
  if (organizing) {
    organizing = false;
    return;
  }
  if (busy) return;
  organizing = true;
  void change("Organizing…", async () => {
    let undo: unknown[] = [];
    let left = notebook?.unfiled.length ?? 0;
    while (organizing && left) {
      busy = `Organizing ${plural(left, "fact")}…`;
      draw();
      notebook = await send("/organize", {});
      undo = [...(notebook.undo ?? []), ...undo];
      if (notebook.unfiled.length >= left) break;
      left = notebook.unfiled.length;
    }
    const remaining = notebook?.unfiled.length ?? 0;
    return {
      text: remaining ? `${plural(remaining, "fact")} still unfiled.` : "Every fact is on a page.",
      ...(undo.length ? { undo } : {}),
    };
  });
}

function updated(ms: number): string {
  if (Date.now() - ms < 7 * DAY_MS) return `Updated ${relTime(ms)}`;
  return `Updated ${new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

function markdown(): string {
  if (!notebook) return "";
  const section = (title: string, summary: string, facts: Fact[]): string =>
    [`## ${title}`, summary, facts.map((fact) => `- ${fact.text}`).join("\n")].filter(Boolean).join("\n\n");
  return [
    `# ${place!.title}`,
    ...sorted(notebook.pages).map((page) => section(page.title, page.summary, page.facts)),
    ...(notebook.unfiled.length ? [section("Unfiled facts", "", notebook.unfiled)] : []),
  ].join("\n\n");
}

const sorted = (pages: Page[]): Page[] =>
  pages.toSorted((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.title.localeCompare(b.title));

function matches(page: Page): boolean {
  const needle = search.trim().toLowerCase();
  return (
    !needle ||
    [page.title, page.summary, ...page.facts.map((fact) => fact.text)].some((text) =>
      text.toLowerCase().includes(needle),
    )
  );
}

function focusBar(): void {
  place?.host()?.querySelector<HTMLTextAreaElement>(".memory-bar textarea")?.focus();
}

function rowTpl(page: Page): TemplateResult {
  const filed = page.id !== UNFILED;
  return html`<div class="list-row chat-row memory-row">
    <button class="chat-row-open" type="button" @click=${() => show(page.id, true)}>
      <span class="list-row-title memory-row-title" dir="auto">${page.title}</span>
      <span class="memory-row-summary" dir="auto"
        >${filed ? page.summary || (page.facts[0]?.text ?? "") : `${plural(page.facts.length, "fact")} not on a page yet`}</span
      >
      <span class="list-row-date">${updated(page.updatedAt)}</span>
    </button>
    ${
      notebook?.editable && filed
        ? html`<span class="chat-row-actions">
            <button
              class="icon-btn"
              type="button"
              aria-label=${`Change ${page.title}`}
              ${tip(`Tell ${place!.name} what to change`)}
              @click=${() => {
                show(page.id, true);
                focusBar();
              }}
            >
              ${icon(Pencil, 13.5)}
            </button>
            <button
              class="icon-btn"
              type="button"
              aria-label=${`Delete ${page.title}`}
              ${tip("Delete")}
              @click=${() => apply([{ type: "removePage", id: page.id }], `Deleted “${page.title}”.`)}
            >
              ${icon(Trash2, 13.5)}
            </button>
          </span>`
        : nothing
    }
  </div>`;
}

function organizeButton(): TemplateResult {
  return html`<button class="btn" type="button" ?disabled=${Boolean(busy) && !organizing} @click=${organize}>
    ${organizing ? "Stop" : "Organize"}
  </button>`;
}

function indexTpl(book: Notebook): TemplateResult {
  const at = place!;
  const labels: Record<PageKind, string> = {
    profile: at.scope ? "About" : "You",
    topic: "Topics",
    area: "Areas",
    person: "People",
  };
  const shown = sorted(book.pages).filter(matches);
  const unfiled = unfiledPage(book);
  const groups = [
    ...KINDS.map((kind) => ({ label: labels[kind], pages: shown.filter((page) => page.kind === kind) })),
    { label: "Not filed yet", pages: unfiled && matches(unfiled) ? [unfiled] : [] },
  ].filter((group) => group.pages.length);
  let empty = "";
  if (!book.pages.length && !book.unfiled.length) empty = "Nothing remembered yet.";
  else if (!groups.length) empty = "Nothing in memory matches this search.";
  return html`
    ${at.back ? listBackLink(at.back.label, at.back.run) : nothing}
    <div class="list-page-head">
      <div><h1 class="pane-title">${at.title}</h1></div>
      <div class="list-page-actions">
        ${
          empty
            ? nothing
            : html`<button
                class="btn"
                type="button"
                @click=${(e: Event) => void copyText(markdown(), e.currentTarget as HTMLButtonElement)}
              >
                ${icon(Copy, 14)}<span>Copy as Markdown</span>
              </button>`
        }
      </div>
      <label class="list-search"
        >${icon(Search, 16)}<input
          type="search"
          aria-label="Search memory"
          placeholder="Search memory"
          .value=${live(search)}
          @input=${(e: Event) => {
            search = (e.currentTarget as HTMLInputElement).value;
            draw();
          }}
      /></label>
    </div>
    ${
      book.editable && book.unfiled.length
        ? html`<div class="action-notice memory-unfiled">
            <span
              >${plural(book.unfiled.length, "fact")} ${book.unfiled.length === 1 ? "is" : "are"} not on a page
              yet.</span
            >
            ${organizeButton()}
          </div>`
        : nothing
    }
    ${
      empty
        ? html`<div class="empty compact">${empty}</div>`
        : listGroupsTpl(groups.map((group) => ({ label: group.label, body: listRowsTpl(group.pages.map(rowTpl)) })))
    }
  `;
}

function detailTpl(page: Page, editable: boolean): TemplateResult {
  const filed = page.id !== UNFILED;
  let action: TemplateResult | typeof nothing = nothing;
  if (editable && filed)
    action = html`<button
      class="btn"
      type="button"
      ?disabled=${Boolean(busy)}
      @click=${() => apply([{ type: "removePage", id: page.id }], `Deleted “${page.title}”.`)}
    >
      Delete
    </button>`;
  else if (editable) action = organizeButton();
  return html`
    ${listBackLink(place!.title, () => show(null, true))}
    <header class="memory-doc-head">
      <h1 class="pane-title" dir="auto">${page.title}</h1>
      ${action}
    </header>
    <dl class="memory-doc">
      <dt>Last updated</dt>
      <dd>
        ${new Date(page.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
      </dd>
      ${
        page.summary
          ? html`<dt>Summary</dt>
              <dd dir="auto">${page.summary}</dd>`
          : nothing
      }
      <dt>Details</dt>
      <dd>
        ${
          page.facts.length
            ? html`<ul class="memory-facts">
                ${page.facts.map(
                  (fact) =>
                    html`<li class="memory-fact">
                      <span dir="auto">${fact.text}</span>
                      ${
                        editable
                          ? html`<button
                              class="icon-btn compact subtle memory-fact-forget"
                              type="button"
                              aria-label="Forget this fact"
                              ${tip("Forget this fact")}
                              @click=${() => apply([{ type: "remove", ids: [fact.id] }], "Forgot 1 fact.")}
                            >
                              ${icon(Trash2, 13)}
                            </button>`
                          : nothing
                      }
                    </li>`,
                )}
              </ul>`
            : html`<span class="hint">No facts on this page yet.</span>`
        }
      </dd>
    </dl>
  `;
}

function grow(input: HTMLTextAreaElement): void {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

function barTpl(): TemplateResult {
  const linkTpl = (label: string, run: () => void) =>
    html`<button class="memory-bar-link" type="button" @click=${run}>${label}</button>`;
  const detail = outcome?.detail;
  let status: TemplateResult | typeof nothing = nothing;
  if (busy) status = html`<div class="memory-bar-status" role="status"><span>${workingWave()} ${busy}</span></div>`;
  else if (outcome)
    status = html`<div class="memory-bar-status" role="status">
        <span class=${outcome.failed ? "failed" : ""}>${outcome.text}</span>
        <span class="memory-bar-links">
          ${
            detail
              ? linkTpl(detail.open ? "Hide" : detail.label, () => {
                  detail.open = !detail.open;
                  draw();
                })
              : nothing
          }
          ${outcome.undo ? linkTpl("Undo", () => apply(outcome!.undo!, "Change undone.", false)) : nothing}
        </span>
      </div>
      ${detail?.open ? html`<p class="memory-bar-detail" dir="auto">${detail.text}</p>` : nothing}`;
  return html`<form
    class="bot-compose memory-bar"
    @submit=${(e: Event) => {
      e.preventDefault();
      instruct();
    }}
  >
    ${status}
    <div class="composer-wrap">
      <textarea
        class="composer-input"
        rows="1"
        aria-label=${`Tell ${place!.name} what to change`}
        placeholder=${`Tell ${place!.name} what to change`}
        ?disabled=${Boolean(busy)}
        .value=${live(draft)}
        @input=${(e: Event) => {
          const input = e.currentTarget as HTMLTextAreaElement;
          const had = Boolean(draft.trim());
          draft = input.value;
          grow(input);
          if (had !== Boolean(draft.trim())) draw();
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
          e.preventDefault();
          instruct();
        }}
      ></textarea>
      <button class="send-btn" type="submit" aria-label="Send" ?disabled=${Boolean(busy) || !draft.trim()}>
        ${icon(ArrowUp, 16)}
      </button>
    </div>
  </form>`;
}

function draw(): void {
  const host = place?.host();
  if (!place || !host) return;
  const page = shownPage();
  let body: TemplateResult;
  if (notebook) body = page ? detailTpl(page, notebook.editable) : indexTpl(notebook);
  else
    body = html`${place.back ? listBackLink(place.back.label, place.back.run) : nothing}
      <div class="list-page-head">
        <div><h1 class="pane-title">${place.title}</h1></div>
      </div>
      <div class="status" role="status">${notice || "Loading…"}</div>`;
  render(
    html`${place.scope ? nothing : scopedViewTopbar("memory", draw)}
      <div class="bot-page">
        <div class="memory-body">
          ${notebook && notice ? html`<div class="status" role="status">${notice}</div>` : nothing} ${body}
        </div>
        ${notebook?.editable ? barTpl() : nothing}
      </div>`,
    host,
  );
  const input = host.querySelector<HTMLTextAreaElement>(".memory-bar textarea");
  if (input) grow(input);
}
