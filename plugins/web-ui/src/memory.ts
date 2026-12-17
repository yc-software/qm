import { html, nothing, render, type TemplateResult } from "lit";
import { UserRound } from "lucide";
import { api, ApiError } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listPageHeadTpl, listPageTpl } from "./list-page";
import { createNotebook, type NotebookFact } from "./memory-notebook";
import { createMemoryPages, memoryPagesPath, type MemoryPagesSend } from "./memory-pages";
import { botAvatarTpl } from "./bot-presence";
import type { ProjectIcon } from "./core-bridge";
import { appState } from "./shell";
import { relTime } from "./ui";

interface NotebookRow {
  scopeId: string;
  bot?: { id: string; name: string; icon?: ProjectIcon };
  canEdit: boolean;
  updatedAt?: number;
}

const OWN_KEY = "me";
const keyOf = (row: NotebookRow): string => row.bot?.id ?? OWN_KEY;
const nameOf = (row: NotebookRow): string => row.bot?.name ?? "Your memory";
const pathOf = (row: NotebookRow): string =>
  row.bot ? `/api/memory?scope=${encodeURIComponent(row.scopeId)}` : "/api/memory";

type Book = ReturnType<typeof createNotebook> | ReturnType<typeof createMemoryPages>;

let notebooks: NotebookRow[] = [];
let open: { row: NotebookRow; book: Book | null } | null = null;
let pendingKey: string | null = null;
let pendingPage: string | null = null;
let query = "";
let notice = "";
let loading = false;
let host: HTMLElement | null = null;
let loadSeq = 0;

export function resetMemoryState(): void {
  notebooks = [];
  pendingKey = null;
  pendingPage = null;
  notice = "";
  resetActiveNotebook();
}

export function resetActiveNotebook(): void {
  open = null;
  query = "";
}

const linkedPage = (): string | null => new URLSearchParams(location.search).get("page");

const notebookPath = (key: string | null, page: string | null = null): string =>
  deepLinkPath(UI_BASE, "memory", null, null, key) + (key && page ? `?page=${encodeURIComponent(page)}` : "");

export function openNotebookById(key: string): void {
  pendingKey = key;
  pendingPage = linkedPage();
}

export function routeMemoryHistory(key: string | null): void {
  if (appState.currentView !== "memory") return;
  const pages = open?.book && "open" in open.book ? open.book : null;
  const here = pages !== null && keyOf(open!.row) === key;
  if (pages && !pages.open(here ? linkedPage() : null)) return;
  if (!here) void show(key, false, linkedPage());
}

function syncUrl(key: string | null, push: boolean, page: string | null = null): void {
  const next = notebookPath(key, page);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

function glyph(row: NotebookRow): TemplateResult {
  return row.bot ? botAvatarTpl(row.bot, 30) : html`<span class="context-glyph">${icon(UserRound, 16)}</span>`;
}

function search(placeholder: string) {
  return {
    value: query,
    placeholder,
    onInput: (value: string) => {
      query = value;
      draw();
    },
  };
}

function rowTpl(row: NotebookRow): TemplateResult {
  return html`<a
    class="list-row"
    href=${notebookPath(keyOf(row))}
    @click=${(event: MouseEvent) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      void show(keyOf(row), true);
    }}
  >
    <span class="memory-notebook-name">${glyph(row)}<span class="list-row-title" dir="auto">${nameOf(row)}</span></span>
    <span class="list-row-meta">
      <span class="badge">${row.bot ? "Bot" : "Private to you"}</span>
      ${row.canEdit ? nothing : html`<span class="badge">View only</span>`}
      <span class="list-row-date">${row.updatedAt ? `Updated ${relTime(row.updatedAt)}` : "Empty"}</span>
    </span>
  </a>`;
}

function indexTpl(): TemplateResult {
  const needle = query.trim().toLowerCase();
  return listPageTpl({
    title: "Memory",
    subtitle: "What QM and your Bots remember",
    search: search("Search notebooks"),
    rows: notebooks.filter((row) => !needle || nameOf(row).toLowerCase().includes(needle)).map(rowTpl),
    empty: notice || (loading ? "Loading memory…" : "No notebooks match this search."),
  });
}

function backToIndex(): void {
  resetActiveNotebook();
  syncUrl(null, true);
  void renderMemory();
}

function notebookTpl({ row, book }: NonNullable<typeof open>): TemplateResult {
  const pages = book && "open" in book ? book : null;
  if (pages?.reading()) return pages.view(query);
  const noun = pages ? "page" : "fact";
  const canEdit = pages ? pages.writable : row.canEdit;
  const about = row.bot ? `Shared by every conversation with ${row.bot.name}` : "Private to you";
  return html`${listPageHeadTpl({
    ...(notebooks.length > 1 ? { back: { label: "Memory", onBack: backToIndex } } : {}),
    title: html`<span class="memory-title">${glyph(row)}<span dir="auto">${nameOf(row)}</span></span>`,
    subtitle: [about, book?.count(), canEdit ? "" : "View only"].filter(Boolean).join(" · "),
    ...(canEdit && book ? { action: { label: `Add ${noun}`, onClick: book.add } } : {}),
    search: search(`Search ${noun}s`),
  })}
  ${notice ? html`<div class="action-notice memory-notice">${notice}</div>` : nothing}
  ${book ? book.view(query) : nothing}`;
}

function draw(): void {
  if (appState.currentView !== "memory" || !appState.mainEl) return;
  if (!host || host.parentElement !== appState.mainEl) {
    host = document.createElement("div");
    host.className = "pane";
    appState.mainEl.replaceChildren(host);
  }
  render(open ? notebookTpl(open) : indexTpl(), host);
}

const sendPages: MemoryPagesSend = async (method, path, body) => {
  try {
    return { status: 200, data: await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }) };
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, data: e.body };
    throw e;
  }
};

async function show(key: string | null, push = false, page: string | null = null): Promise<void> {
  const only = notebooks.length === 1 ? notebooks[0] : undefined;
  const row = key ? notebooks.find((candidate) => keyOf(candidate) === key) : only;
  const seq = ++loadSeq;
  const linked = row && row !== only ? keyOf(row) : null;
  query = "";
  notice = key && !row ? "That notebook wasn't found, or you don't have access to it." : "";
  open = row ? { row, book: null } : null;
  syncUrl(linked, push);
  draw();
  if (!row) return;
  const change = async (method: string, body: object): Promise<NotebookFact[]> =>
    (await api<{ facts?: NotebookFact[] }>(pathOf(row), { method, body: JSON.stringify(body) })).facts ?? [];
  try {
    const listed = row.bot ? await sendPages("GET", memoryPagesPath(row.scopeId)) : null;
    if (listed && listed.status !== 200 && listed.status !== 404)
      throw new Error(listed.data?.message ?? "Failed to load memory.");
    const facts = listed?.status === 200 ? [] : ((await api<{ facts?: NotebookFact[] }>(pathOf(row))).facts ?? []);
    if (seq !== loadSeq || appState.currentView !== "memory") return;
    if (listed?.status === 200) {
      const pages = createMemoryPages({
        scope: row.scopeId,
        owner: nameOf(row),
        listing: listed.data,
        send: sendPages,
        href: (slug) => notebookPath(linked, slug),
        go: (slug) => {
          syncUrl(linked, true, slug);
          pages.open(slug);
        },
        redraw: draw,
      });
      open = { row, book: pages };
      if (page) {
        syncUrl(linked, false, page);
        pages.open(page);
      }
    } else open = { row, book: createNotebook({ facts, canEdit: row.canEdit, change, redraw: draw }) };
  } catch (e) {
    if (seq !== loadSeq || appState.currentView !== "memory") return;
    notice = errMessage(e, "Failed to load memory.");
  }
  draw();
}

export async function renderMemory(): Promise<void> {
  if (appState.currentView !== "memory") return;
  const seq = ++loadSeq;
  loading = true;
  draw();
  try {
    const loaded = await api<{ notebooks?: NotebookRow[] }>("/api/memory/notebooks");
    if (seq !== loadSeq || appState.currentView !== "memory") return;
    notebooks = loaded.notebooks ?? [];
    loading = false;
  } catch (e) {
    if (seq !== loadSeq || appState.currentView !== "memory") return;
    notice = errMessage(e, "Failed to load memory.");
    loading = false;
    return draw();
  }
  const [wanted, page] = [pendingKey, pendingPage];
  pendingKey = pendingPage = null;
  await show(wanted, false, page);
}
