import { html, nothing, render, type TemplateResult } from "lit";
import { ArrowUp, Copy, Pencil, Trash2 } from "lucide";
import "./memory.css";
import { plural } from "./admin/activity";
import { composerInput, imeComposing, resizeComposerInput } from "./composer-input";
import { api } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listBackLink, listPageHeadTpl, listPageTpl } from "./list-page";
import { appState, can, replacePanePreservingFocus } from "./shell";
import { tip } from "./tooltip";
import { brandName, copyText, listWhen, workingWave } from "./ui";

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
  veiled?: boolean;
  facts: Fact[];
}

interface Notebook {
  editable: boolean;
  pages: Page[];
  unfiled: Fact[];
  undo?: unknown[];
  explanation?: string;
  next?: string;
  undone?: boolean;
}

interface MemoryPlace {
  scope: string | null;
  name: string;
  title: string;
  path: string;
  host: () => HTMLElement | null;
  back?: { label: string; run: () => void };
}

interface Outcome {
  text: string;
  did?: string;
  undone?: boolean;
  detail?: { label: string; text: string; open: boolean };
  undo?: unknown[];
  failed?: boolean;
}

const UNFILED = "unfiled";
const KINDS: PageKind[] = ["profile", "topic", "area", "person"];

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
let held: { undo: unknown[]; last: string } | null = null;
let personalHost: HTMLElement | null = null;

export function resetMemoryPagesState(): void {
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
  held = null;
  personalHost = null;
}

export function openMemoryPageById(id: string): void {
  if (memoryPages()) pendingId = id;
}

export const memoryPageInView = (): string | null => pendingId ?? (place === personalPlace ? openId : null);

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
    personalHost.className = "pane bot-pane-chat";
    return personalHost;
  },
};

const pagePath = (id: string | null): string => (id ? `${place!.path}/${encodeURIComponent(id)}` : place!.path);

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

async function showMemory(at: MemoryPlace = personalPlace): Promise<void> {
  if (place?.scope !== at.scope) {
    const wanted = pendingId;
    resetMemoryPagesState();
    pendingId = wanted;
  }
  place = at;
  openId = pendingId;
  draw();
  await load(at);
}

export function memoryPages(): typeof showMemory | null {
  return can("memory-pages") ? showMemory : null;
}

async function send(path: string, body: Record<string, unknown>): Promise<Notebook> {
  const scope = place?.scope;
  const book = await api<Notebook>(`/api/memory/pages${path}`, {
    method: "POST",
    body: JSON.stringify({ ...(scope ? { scope } : {}), ...body }),
  });
  if (place?.scope !== scope) throw new Error("This memory is no longer open.");
  return book;
}

async function change(label: string, run: () => Promise<Outcome>): Promise<void> {
  const scope = place?.scope;
  busy = label;
  outcome = null;
  draw();
  let next: Outcome;
  try {
    next = await run();
  } catch (e) {
    next = { text: errMessage(e, "That didn't work. Nothing was changed."), failed: true };
  }
  if (place?.scope !== scope) return;
  busy = "";
  organizing = false;
  outcome = next;
  if (next.undo) held = { undo: next.undo, last: next.did ?? next.detail?.text ?? next.text };
  else if (next.undone) held = null;
  show(openId, false);
}

function instruct(): void {
  const instruction = draft.trim();
  if (!instruction || busy) return;
  void change("Working through memory…", async () => {
    notebook = await send("/instruct", { instruction, ...(openId ? { pageId: openId } : {}), ...held });
    const text = notebook.explanation ?? "";
    draft = "";
    if (notebook.undone) return { text: "Change undone.", undone: true };
    if (!notebook.undo?.length) return { text: text || "No changes were made." };
    return {
      text: "Memory updated.",
      undo: notebook.undo,
      ...(text ? { detail: { label: "See what changed", text, open: false } } : {}),
    };
  });
}

function apply(changes: unknown[], done: string, undoable = true, did = done): void {
  if (busy) return;
  void change("Saving…", async () => {
    notebook = await send("", { changes });
    return {
      text: done,
      did,
      undone: !undoable,
      ...(undoable && notebook.undo?.length ? { undo: notebook.undo } : {}),
    };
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
    let after: string | undefined;
    let cut = "";
    do {
      busy = `Organizing ${plural(notebook?.unfiled.length ?? 0, "fact")}…`;
      draw();
      try {
        notebook = await send("/organize", after ? { after } : {});
      } catch (e) {
        if (!undo.length) throw e;
        cut = "Organizing stopped before it finished. ";
        break;
      }
      undo = [...(notebook.undo ?? []), ...undo];
      after = notebook.next;
    } while (organizing && after);
    const remaining = notebook?.unfiled.length ?? 0;
    return {
      text: remaining ? `${cut}${plural(remaining, "fact")} still unfiled.` : "Every fact is on a page.",
      ...(undo.length ? { undo, did: "Organize filed unfiled facts onto pages." } : {}),
    };
  });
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
  let actions: TemplateResult | typeof nothing = nothing;
  if (notebook?.editable && filed && !page.veiled)
    actions = html`<span class="chat-row-actions">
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
    </span>`;
  else if (notebook?.editable)
    actions = html`<span class="chat-row-actions memory-row-spacer" aria-hidden="true"
      ><span class="icon-btn"></span><span class="icon-btn"></span
    ></span>`;
  return html`<div class="list-row chat-row">
    <a
      class="chat-row-open"
      href=${pagePath(page.id)}
      @click=${(e: MouseEvent) => {
        if (!isPlainLeftClick(e)) return;
        e.preventDefault();
        show(page.id, true);
      }}
    >
      <span class="list-row-title memory-row-title" dir="auto">${page.title}</span>
      <span class="memory-row-summary" dir="auto"
        >${filed ? page.summary || (page.facts[0]?.text ?? "") : `${plural(page.facts.length, "fact")} not on a page yet`}</span
      >
      <span class="list-row-date">Updated ${listWhen(page.updatedAt)}</span>
    </a>
    ${actions}
  </div>`;
}

function staleTpl(): TemplateResult | typeof nothing {
  return notebook && notice ? html`<div class="action-notice memory-unfiled" role="alert">${notice}</div>` : nothing;
}

function organizeButton(): TemplateResult {
  return html`<button class="btn" type="button" ?disabled=${Boolean(busy) && !organizing} @click=${organize}>
    ${organizing ? "Stop" : "Organize"}
  </button>`;
}

function indexTpl(book: Notebook | null): TemplateResult {
  const at = place!;
  const labels: Record<PageKind, string> = {
    profile: at.scope ? "About" : "You",
    topic: "Topics",
    area: "Areas",
    person: "People",
  };
  const shown = sorted(book?.pages ?? []).filter(matches);
  const unfiled = book && unfiledPage(book);
  const groups = [
    ...KINDS.map((kind) => ({ label: labels[kind], pages: shown.filter((page) => page.kind === kind) })),
    { label: "Not filed yet", pages: unfiled && matches(unfiled) ? [unfiled] : [] },
  ].filter((group) => group.pages.length);
  let empty = "";
  if (!book) empty = notice || "Loading…";
  else if (!book.pages.length && !book.unfiled.length) empty = "Nothing remembered yet.";
  else if (!groups.length) empty = "Nothing in memory matches this search.";
  return html`
    ${at.back ? listBackLink(at.back.label, at.back.run) : nothing}
    ${listPageTpl({
      title: at.title,
      ...(empty
        ? {}
        : {
            controls: html`<button
              class="btn"
              type="button"
              @click=${(e: Event) => void copyText(markdown(), e.currentTarget as HTMLButtonElement)}
            >
              ${icon(Copy, 14)}<span>Copy as Markdown</span>
            </button>`,
          }),
      search: {
        value: search,
        placeholder: "Search memory",
        onInput: (value) => {
          search = value;
          draw();
        },
      },
      filters: html`${staleTpl()}
      ${
        book?.editable && book.unfiled.length
          ? html`<div class="action-notice memory-unfiled">
              <span
                >${plural(book.unfiled.length, "fact")} ${book.unfiled.length === 1 ? "is" : "are"} not on a page
                yet.</span
              >
              ${organizeButton()}
            </div>`
          : nothing
      }`,
      rows: [],
      groups: groups.map((group) => ({ label: group.label, rows: group.pages.map(rowTpl) })),
      empty,
    })}
  `;
}

function detailTpl(page: Page, editable: boolean): TemplateResult {
  const filed = page.id !== UNFILED;
  let controls: TemplateResult | undefined;
  if (editable && filed && !page.veiled)
    controls = html`<button
      class="btn"
      type="button"
      ?disabled=${Boolean(busy)}
      @click=${() => apply([{ type: "removePage", id: page.id }], `Deleted “${page.title}”.`)}
    >
      Delete
    </button>`;
  else if (editable && !filed) controls = organizeButton();
  return html`
    ${listBackLink(place!.title, () => show(null, true))}
    ${listPageHeadTpl({ title: page.title, ...(controls ? { controls } : {}) })} ${staleTpl()}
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
        ${page.facts.length ? nothing : "No facts on this page yet."}
        <ul class="memory-page-facts">
          ${page.facts.map(
            (fact) =>
              html`<li class="memory-page-fact">
                <span dir="auto">${fact.text}</span>
                ${
                  editable
                    ? html`<button
                        class="icon-btn compact subtle memory-page-fact-forget"
                        type="button"
                        aria-label="Forget this fact"
                        ${tip("Forget this fact")}
                        @click=${() =>
                          apply(
                            [{ type: "remove", ids: [fact.id] }],
                            "Forgot 1 fact.",
                            true,
                            `Forgot the fact "${fact.text}" from ${page.title}.`,
                          )}
                      >
                        ${icon(Trash2, 13)}
                      </button>`
                    : nothing
                }
              </li>`,
          )}
        </ul>
      </dd>
    </dl>
  `;
}

function barTpl(): TemplateResult {
  const action = (label: string, run: () => void) =>
    html`<button class="btn" type="button" @click=${run}>${label}</button>`;
  const detail = outcome?.detail;
  let status: TemplateResult | typeof nothing = nothing;
  if (busy) status = html`<div class="action-notice" role="status">${workingWave()} ${busy}</div>`;
  else if (outcome?.failed)
    status = html`<div class="form-error persona-action-error" role="alert">${outcome.text}</div>`;
  else if (outcome)
    status = html`<div class="action-notice memory-bar-status" role="status">
        <span dir="auto">${outcome.text}</span>
        ${
          detail
            ? action(detail.open ? "Hide" : detail.label, () => {
                detail.open = !detail.open;
                draw();
              })
            : nothing
        }
        ${outcome.undo ? action("Undo", () => apply(outcome!.undo!, "Change undone.", false)) : nothing}
      </div>
      ${detail?.open ? html`<div class="action-notice" dir="auto">${detail.text}</div>` : nothing}`;
  const ask = `Tell ${place!.name} what to change`;
  return html`<div class="bot-compose">
    <div class="memory-bar">
      ${status}
      <form
        class="composer-wrap"
        @submit=${(e: Event) => {
          e.preventDefault();
          instruct();
        }}
      >
        ${composerInput({
          value: draft,
          placeholder: ask,
          label: ask,
          disabled: Boolean(busy),
          onInput: (e) => {
            const input = e.currentTarget as HTMLTextAreaElement;
            const had = Boolean(draft.trim());
            draft = input.value;
            resizeComposerInput(input);
            if (had !== Boolean(draft.trim())) draw();
          },
          onKeydown: (e) => {
            if (e.key !== "Enter" || e.shiftKey || imeComposing(e)) return;
            e.preventDefault();
            instruct();
          },
        })}
        <div class="composer-toolbar">
          <div class="composer-left"></div>
          <div class="composer-right">
            <button
              class="send-btn"
              type="submit"
              aria-label="Send"
              ${tip("Send")}
              ?disabled=${Boolean(busy) || !draft.trim()}
            >
              ${icon(ArrowUp, 16)}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>`;
}

function draw(): void {
  const host = place?.host();
  if (!place || !host) return;
  const page = shownPage();
  render(
    html`<div class="bot-page">
      <div class="memory-body">${page ? detailTpl(page, notebook!.editable) : indexTpl(notebook)}</div>
      ${notebook?.editable ? barTpl() : nothing}
    </div>`,
    host,
  );
  const input = host.querySelector<HTMLTextAreaElement>(".memory-bar textarea");
  if (input) resizeComposerInput(input);
}
