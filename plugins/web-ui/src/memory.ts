import { html, nothing, render, type TemplateResult } from "lit";
import { UserRound } from "lucide";
import { api } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listPageHeadTpl, listPageTpl } from "./list-page";
import { createNotebook, type NotebookFact } from "./memory-notebook";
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

let notebooks: NotebookRow[] = [];
let open: { row: NotebookRow; notebook: ReturnType<typeof createNotebook> | null } | null = null;
let pendingKey: string | null = null;
let query = "";
let notice = "";
let loading = false;
let host: HTMLElement | null = null;
let loadSeq = 0;

export function resetMemoryState(): void {
  notebooks = [];
  pendingKey = null;
  notice = "";
  resetActiveNotebook();
}

export function resetActiveNotebook(): void {
  open = null;
  query = "";
}

export function openNotebookById(key: string): void {
  pendingKey = key;
}

export function routeMemoryHistory(key: string | null): void {
  if (appState.currentView === "memory") void show(key);
}

function syncUrl(key: string | null, push: boolean): void {
  const next = deepLinkPath(UI_BASE, "memory", null, null, key);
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
    href=${deepLinkPath(UI_BASE, "memory", null, null, keyOf(row))}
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

function notebookTpl({ row, notebook }: NonNullable<typeof open>): TemplateResult {
  const noun = row.bot ? "topic" : "fact";
  const about = row.bot ? `Shared by every conversation with ${row.bot.name}` : "Private to you";
  return html`${listPageHeadTpl({
    ...(notebooks.length > 1 ? { back: { label: "Memory", onBack: backToIndex } } : {}),
    title: html`<span class="memory-title">${glyph(row)}<span dir="auto">${nameOf(row)}</span></span>`,
    subtitle: [about, notebook?.count(), row.canEdit ? "" : "View only"].filter(Boolean).join(" · "),
    ...(row.canEdit && notebook ? { action: { label: `Add ${noun}`, onClick: notebook.add } } : {}),
    search: search(`Search ${noun}s`),
  })}
  ${notice ? html`<div class="action-notice memory-notice">${notice}</div>` : nothing}
  ${notebook ? notebook.view(query) : nothing}`;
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

async function show(key: string | null, push = false): Promise<void> {
  const only = notebooks.length === 1 ? notebooks[0] : undefined;
  const row = key ? notebooks.find((candidate) => keyOf(candidate) === key) : only;
  const seq = ++loadSeq;
  query = "";
  notice = key && !row ? "That notebook wasn't found, or you don't have access to it." : "";
  open = row ? { row, notebook: null } : null;
  syncUrl(row && row !== only ? keyOf(row) : null, push);
  draw();
  if (!row) return;
  const change = async (method: string, body: object): Promise<NotebookFact[]> =>
    (await api<{ facts?: NotebookFact[] }>(pathOf(row), { method, body: JSON.stringify(body) })).facts ?? [];
  try {
    const { facts } = await api<{ facts?: NotebookFact[] }>(pathOf(row));
    if (seq !== loadSeq || appState.currentView !== "memory") return;
    const notebook = createNotebook({
      facts: facts ?? [],
      topics: Boolean(row.bot),
      canEdit: row.canEdit,
      change,
      redraw: draw,
    });
    open = { row, notebook };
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
  const wanted = pendingKey;
  pendingKey = null;
  await show(wanted);
}
