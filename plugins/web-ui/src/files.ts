import "./files.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { CircleAlert, Plus, Search, X } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { contextsState, ensureContexts, personalScopeId, scopeTitle } from "./contexts";
import { api, ApiError, fileContentUrl } from "./core-bridge";
import { isPlainLeftClick } from "./deep-link";
import { createFileDragState } from "./file-drag";
import {
  FILE_FACETS,
  fileFacet,
  fileListNeedsAllPages,
  fileLook,
  fileMatches,
  shelveFiles,
  type FileFilters,
  type FileItem,
  type FileRow,
  type FileSource,
} from "./file-list";
import { openFilePreview, openFilePreviews, type PreviewFile } from "./file-open.ts";
import {
  fileProvenance,
  fileSourceLabel,
  fileTile,
  fileWhen,
  ghostTiles,
  fileTileOf,
  neighbourTile,
  uploadTile,
  watchFilePeeks,
} from "./file-tile";
import { droppedFiles, uploadFile, type FileUpload } from "./file-upload";
import { carriesFiles } from "./folder-drop";
import { icon } from "./icons";
import { browserRenderableImage } from "./media-layout";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { appState, syncUrlFromState } from "./shell";
import { brandName, formatBytes } from "./ui";
import { isTouch } from "./viewport";

const PAGE_SIZE = 60;
const SOURCES: readonly FileSource[] = ["made", "added", "shared"];

let fileRows: FileRow[] = [];
let filesNotice = "";
let filesSaid = "";
let filesScope: string | null = null;
let filesFilters: FileFilters = { query: "", facet: null, source: null };
let filesLoading = false;
let filesLoadingMore = false;
let filesNextCursor: string | null = null;
let filesHost: HTMLElement | null = null;
let filesRequestSeq = 0;
let filesLoadAllQueued = false;
let uploads: FileUpload[] = [];
let uploadsRunning = false;
let freshFiles = new Set<string>();
let moreWatch: IntersectionObserver | null = null;
let moreFailed = false;

function placeDropVeil(): void {
  filesHost?.style.setProperty("--files-drop-top", `${filesHost.scrollTop}px`);
  filesHost?.style.setProperty("--files-drop-height", `${filesHost.clientHeight}px`);
}

const filesDrag = createFileDragState((dragging) => {
  if (!filesHost) return;
  placeDropVeil();
  filesHost.classList.toggle("dragging", dragging);
  if (dragging) filesHost.addEventListener("scroll", placeDropVeil);
  else filesHost.removeEventListener("scroll", placeDropVeil);
});

function fileScope(f: FileItem): string | null {
  return f.createdInScope ?? (f.ownerScopeId?.startsWith("personal:") ? f.ownerScopeId : null) ?? personalScopeId();
}

function filePlace(f: FileItem): string | null {
  const scope = fileScope(f);
  return filesScope || !scope || scope === personalScopeId() ? null : scopeTitle(scope);
}

function visibleFiles(): FileRow[] {
  return fileRows
    .filter((f) => !filesScope || fileScope(f) === filesScope)
    .filter((f) => fileMatches(f, filesFilters, filePlace(f) ?? ""))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function setFilters(next: Partial<FileFilters>): void {
  filesFilters = { ...filesFilters, ...next };
  freshFiles = new Set();
  drawFiles();
  void loadAllFiles();
}

function facetChip<T extends string>(value: T, label: string, current: T | null, pick: (value: T | null) => void) {
  const on = current === value;
  return html`<button
    class="files-facet"
    type="button"
    aria-pressed=${on ? "true" : "false"}
    @click=${() => pick(on ? null : value)}
  >
    ${label}
  </button>`;
}

function facetsTpl(): TemplateResult | typeof nothing {
  if (!fileRows.length) return nothing;
  const partial = Boolean(filesNextCursor);
  const facets = new Set(fileRows.map((f) => fileFacet(fileLook(f.name, f.mimetype))));
  const sources = new Set(fileRows.map((f) => f.source));
  const kinds = FILE_FACETS.filter(([facet]) => partial || facets.has(facet) || filesFilters.facet === facet);
  const origins = SOURCES.filter((source) => partial || sources.has(source) || filesFilters.source === source);
  const showKinds = kinds.length > 1 || filesFilters.facet;
  const showOrigins = origins.length > 1 || filesFilters.source;
  if (!showKinds && !showOrigins) return nothing;
  return html`<div class="files-facets" role="group" aria-label="Filter files">
    ${showKinds ? kinds.map(([facet, label]) => facetChip(facet, label, filesFilters.facet, (v) => setFilters({ facet: v }))) : nothing}
    ${showKinds && showOrigins ? html`<span class="files-facets-rule" role="presentation"></span>` : nothing}
    ${
      showOrigins
        ? origins.map((source) =>
            facetChip(source, fileSourceLabel(source), filesFilters.source, (v) => setFilters({ source: v })),
          )
        : nothing
    }
  </div>`;
}

function emptyTpl(filtered: boolean): TemplateResult {
  if (filtered)
    return html`<div class="files-none">
      <strong>Nothing matches</strong>
      <button class="btn" type="button" @click=${() => setFilters({ query: "", facet: null, source: null })}>
        Show all files
      </button>
    </div>`;
  return html`<button class="files-empty" type="button" @click=${pickFiles}>
    <span class="files-fan" aria-hidden="true"><i></i><i></i><i></i></span>
    <strong>Nothing here yet</strong>
    <span
      >${isTouch() ? "Tap to choose files." : "Drop files or folders here, or click to choose."} Whatever ${brandName()}
      makes for you lands here too.</span
    >
  </button>`;
}

function shelvesTpl(visible: FileRow[]): TemplateResult {
  return html`${shelveFiles(visible, Date.now()).map(
    ([label, files]) =>
      html`<section class="files-shelf" aria-label=${label}>
        <h2>${label} <small>${files.length}</small></h2>
        <div class="files-grid">
          ${repeat(
            files,
            (f) => f.id,
            (f) =>
              fileTile(f, { place: filePlace(f), fresh: freshFiles.has(f.id), onOpen: openFile, redraw: drawFiles }),
          )}
        </div>
      </section>`,
  )}`;
}

function uploadScope(): string | null {
  return filesScope ?? personalScopeId();
}

function sheetTpl(visible: FileRow[], filtered: boolean): TemplateResult {
  const adding = uploads.filter((upload) => upload.scope === uploadScope());
  if (filesLoading && !fileRows.length && !adding.length)
    return html`<section class="files-shelf" aria-label="Loading files">
      <h2 class="ghost">&nbsp;</h2>
      ${ghostTiles(8)}
    </section>`;
  if (!adding.length) return visible.length ? shelvesTpl(visible) : emptyTpl(filtered);
  return html`<section class="files-shelf" aria-label="Adding">
      <h2>Adding</h2>
      <div class="files-grid">
        ${repeat(
          adding,
          (upload) => upload.key,
          (upload) => uploadTile(upload),
        )}
      </div>
    </section>
    ${shelvesTpl(visible)}`;
}

function drawFiles(): void {
  if (appState.currentView !== "files" || !appState.mainEl) return;
  if (!filesHost || filesHost.parentElement !== appState.mainEl) {
    filesHost = document.createElement("div");
    filesHost.className = "pane files-page";
    filesHost.addEventListener("dragenter", onFileDrag);
    filesHost.addEventListener("dragover", onFileDrag);
    filesHost.addEventListener("drop", onFileDrop);
    filesHost.addEventListener("keydown", onFilesKey);
    appState.mainEl.replaceChildren(filesHost);
    moreWatch?.disconnect();
    moreWatch =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (!moreFailed && entries.some((entry) => entry.isIntersecting)) void loadMoreFiles();
            },
            { root: filesHost, rootMargin: "60% 0px" },
          );
  }
  const visible = visibleFiles();
  const filtered = fileListNeedsAllPages(filesFilters);
  filesHost.classList.toggle("scoped-view", Boolean(scopedSession.active));
  render(
    html`
      ${scopedViewTopbar("files", drawFiles)}
      <div class="list-page-head">
        <div><h1 class="pane-title">Files</h1></div>
        <div class="list-page-actions">
          <button class="btn primary list-page-action" type="button" @click=${pickFiles}>
            ${icon(Plus, 15)}<span>Add files</span>
          </button>
        </div>
        <label class="list-search"
          >${icon(Search, 16)}<input
            type="search"
            aria-label="Search files"
            placeholder="Search files…"
            .value=${live(filesFilters.query)}
            @input=${(e: Event) => setFilters({ query: (e.currentTarget as HTMLInputElement).value })}
        /></label>
      </div>
      ${facetsTpl()}
      ${
        filesNotice
          ? html`<div class="files-notice" role="alert">
              ${icon(CircleAlert, 15)}<span>${filesNotice}</span
              ><button
                class="icon-btn compact"
                type="button"
                aria-label="Dismiss"
                @click=${() => {
                  filesNotice = "";
                  drawFiles();
                }}
              >
                ${icon(X, 14)}
              </button>
            </div>`
          : nothing
      }
      <div class="sr-only" aria-live="polite">${filesSaid}</div>
      ${sheetTpl(visible, filtered)}
      ${
        filesNextCursor
          ? html`<div class="list-footer files-more">
              <button
                class="btn"
                type="button"
                ?disabled=${filesLoadingMore}
                @click=${() => {
                  moreFailed = false;
                  void loadMoreFiles();
                }}
              >
                ${filesLoadingMore ? "Loading…" : "Load more"}
              </button>
            </div>`
          : nothing
      }
      <div class="files-drop" aria-hidden="true">
        <div class="files-drop-frame">
          <span class="files-fan"><i></i><i></i><i></i></span>
          <strong>Drop to add</strong>
          <span>Folders arrive as a zip.</span>
        </div>
      </div>
    `,
    filesHost,
  );
  watchFilePeeks(filesHost, visible, drawFiles);
  const more = filesHost.querySelector(".files-more");
  moreWatch?.disconnect();
  if (more) moreWatch?.observe(more);
}

function tileOf(id: string): HTMLElement | null {
  return filesHost ? fileTileOf(filesHost, id) : null;
}

function fileNote(f: FileRow): string {
  return [fileProvenance(f, filePlace(f)), fileWhen(f.createdAt)].filter(Boolean).join(" · ");
}

function previewOf(f: FileRow): PreviewFile {
  return {
    name: f.name,
    href: fileContentUrl(f.id, f.name),
    mimetype: f.mimetype,
    size: f.sizeBytes,
    detail: `${formatBytes(f.sizeBytes)} · ${fileNote(f)}`,
  };
}

function returnToTile(id: string | null): void {
  const tile = id ? tileOf(id) : null;
  tile?.focus({ preventScroll: true });
  tile?.scrollIntoView({ block: "nearest" });
}

function showFile(file: FileRow, among: readonly FileRow[]): boolean {
  const rows = among.includes(file) ? among.filter((f) => f.openable) : [file];
  return openFilePreviews(rows.map(previewOf), rows.indexOf(file), {
    originOf: (index) => tileOf(rows[index]!.id)?.querySelector(".file-tile-view") ?? null,
    onShow: (index) => {
      const last = shownFileId;
      shownFileId = index === null ? null : rows[index]!.id;
      syncUrlFromState();
      if (index === null) returnToTile(last);
    },
  });
}

function openFile(event: MouseEvent, file: FileRow): void {
  if (isPlainLeftClick(event) && showFile(file, visibleFiles())) event.preventDefault();
}

function onFilesKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (!filesHost?.isConnected) return;
  const target = event.target as HTMLElement;
  const search = filesHost.querySelector<HTMLInputElement>(".list-search input");
  if (target === search) {
    if (event.key === "Escape" && filesFilters.query) setFilters({ query: "" });
    if (event.key === "ArrowDown") filesHost.querySelector<HTMLElement>("a.file-tile")?.focus();
    return;
  }
  const tile = target.closest<HTMLElement>("a.file-tile");
  if (tile && event.key === " ") {
    event.preventDefault();
    tile.click();
    return;
  }
  if (tile && event.key.startsWith("Arrow")) {
    const next = neighbourTile(filesHost, tile, event.key);
    if (!next) return;
    event.preventDefault();
    next.focus();
    return;
  }
  if (
    event.key.length === 1 &&
    event.key !== " " &&
    !event.repeat &&
    !target.closest("input, textarea, select, button, [contenteditable], dialog")
  )
    search?.focus();
}

async function refreshFirstPage(): Promise<void> {
  const requestSeq = filesRequestSeq;
  try {
    const page = await fetchFilePage();
    if (requestSeq !== filesRequestSeq) return;
    mergeRows(page.rows);
    if (!fileRows.length) filesNextCursor = page.nextCursor;
  } catch (e) {
    if (requestSeq === filesRequestSeq) filesNotice = errMessage(e, "Failed to load files.");
  }
}

async function runUploads(): Promise<void> {
  if (uploadsRunning) return;
  uploadsRunning = true;
  const known = new Set(fileRows.map((f) => f.id));
  let added = 0;
  const troubles: string[] = [];
  for (let next = uploads.find((u) => u.state === "waiting"); next; next = uploads.find((u) => u.state === "waiting")) {
    next.state = "sending";
    drawFiles();
    try {
      await uploadFile(next.file, next.scope);
      added++;
      uploads = uploads.filter((u) => u !== next);
      if (next.picture) URL.revokeObjectURL(next.picture);
    } catch (e) {
      next.state = "failed";
      troubles.push(`Couldn't add "${next.file.name}": ${errMessage(e, "Upload failed.")}`);
    }
  }
  const failed = uploads.length;
  for (const upload of uploads) if (upload.picture) URL.revokeObjectURL(upload.picture);
  uploads = [];
  uploadsRunning = false;
  if (failed)
    filesNotice = [added ? `Added ${added} of ${added + failed}.` : "", ...troubles].filter(Boolean).join(" ");
  filesSaid = added ? `Added ${added} ${added === 1 ? "file" : "files"}.` : "";
  if (!added) return drawFiles();
  await refreshFirstPage();
  freshFiles = new Set(fileRows.filter((f) => !known.has(f.id)).map((f) => f.id));
  drawFiles();
  filesHost?.scrollTo({ top: 0, behavior: "smooth" });
}

function addFiles(files: readonly globalThis.File[], troubles: readonly string[] = []): void {
  if (troubles.length) filesNotice = troubles.join(" ");
  const scope = uploadScope();
  const added = files.map((file): FileUpload => ({
    key: crypto.randomUUID(),
    file,
    scope,
    picture: browserRenderableImage(file.type) ? URL.createObjectURL(file) : null,
    state: "waiting",
  }));
  uploads = [...uploads, ...added];
  drawFiles();
  filesHost?.scrollTo({ top: 0, behavior: "smooth" });
  void runUploads();
}

function pickFiles(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = () => addFiles(Array.from(input.files ?? []));
  input.click();
}

function onFileDrag(e: DragEvent): void {
  if (!carriesFiles(e.dataTransfer)) return;
  e.preventDefault();
  if (e.type === "dragenter") filesDrag.enter(e);
}

function onFileDrop(e: DragEvent): void {
  if (!carriesFiles(e.dataTransfer)) return;
  e.preventDefault();
  e.stopPropagation();
  filesDrag.reset();
  void droppedFiles(e.dataTransfer).then(({ files, troubles }) => addFiles(files, troubles));
}

function onFilesPaste(e: ClipboardEvent): void {
  if (!filesHost?.isConnected) return;
  if ((e.target as HTMLElement | null)?.closest("input, textarea, [contenteditable], dialog")) return;
  const files = Array.from(e.clipboardData?.files ?? []);
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
}

if (typeof document !== "undefined") {
  document.addEventListener("keydown", (event) => {
    if (event.target === document.body) onFilesKey(event);
  });
  document.addEventListener("paste", onFilesPaste);
}

function rowsFromPage(r: { owned?: FileItem[]; shared?: FileItem[] }): FileRow[] {
  return [
    ...(r.owned ?? []).map((f): FileRow => ({ ...f, source: f.direction === "out" ? "made" : "added" })),
    ...(r.shared ?? []).map((f): FileRow => ({ ...f, source: "shared" })),
  ];
}

async function fetchFilePage(
  cursor?: string,
  scope = filesScope,
): Promise<{ rows: FileRow[]; nextCursor: string | null }> {
  const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) q.set("cursor", cursor);
  if (scope) q.set("scope", scope);
  const r = await api<{ owned?: FileItem[]; shared?: FileItem[]; nextCursor?: string }>(`/api/files?${q.toString()}`);
  return { rows: rowsFromPage(r), nextCursor: r.nextCursor ?? null };
}

function mergeRows(rows: readonly FileRow[]): void {
  const byId = new Map(fileRows.map((f) => [f.id, f]));
  for (const row of rows) byId.set(row.id, row);
  fileRows = [...byId.values()];
}

async function loadMoreFiles(): Promise<void> {
  if (!filesNextCursor || filesLoadingMore) return;
  const requestSeq = filesRequestSeq;
  const scope = filesScope;
  filesLoadingMore = true;
  drawFiles();
  try {
    const page = await fetchFilePage(filesNextCursor, scope);
    if (requestSeq !== filesRequestSeq) return;
    mergeRows(page.rows);
    filesNextCursor = page.nextCursor;
  } catch (e) {
    if (requestSeq !== filesRequestSeq) return;
    filesNotice = errMessage(e, "Failed to load more files.");
    moreFailed = true;
  }
  if (requestSeq !== filesRequestSeq) return;
  filesLoadingMore = false;
  drawFiles();
  if (filesLoadAllQueued) {
    filesLoadAllQueued = false;
    void loadAllFiles();
  }
}

async function loadAllFiles(): Promise<void> {
  if (!fileListNeedsAllPages(filesFilters) || !filesNextCursor) return;
  if (filesLoadingMore) {
    filesLoadAllQueued = true;
    return;
  }
  const requestSeq = filesRequestSeq;
  const scope = filesScope;
  filesLoadingMore = true;
  drawFiles();
  try {
    while (filesNextCursor && requestSeq === filesRequestSeq) {
      const page = await fetchFilePage(filesNextCursor, scope);
      if (requestSeq !== filesRequestSeq) return;
      mergeRows(page.rows);
      filesNextCursor = page.nextCursor;
    }
  } catch (e) {
    if (requestSeq !== filesRequestSeq) return;
    filesNotice = errMessage(e, "Failed to load all matching files.");
  }
  if (requestSeq !== filesRequestSeq) return;
  filesLoadAllQueued = false;
  filesLoadingMore = false;
  drawFiles();
}

async function loadFiles(seq: number): Promise<void> {
  const requestSeq = ++filesRequestSeq;
  filesLoadAllQueued = false;
  filesLoadingMore = false;
  moreFailed = false;
  filesLoading = true;
  await ensureContexts();
  drawFiles();
  try {
    const page = await fetchFilePage();
    if (requestSeq !== filesRequestSeq || seq !== appState.viewRenderSeq || appState.currentView !== "files") return;
    fileRows = page.rows;
    filesNextCursor = page.nextCursor;
    void loadAllFiles();
  } catch (e) {
    if (requestSeq !== filesRequestSeq || seq !== appState.viewRenderSeq || appState.currentView !== "files") return;
    filesNotice = errMessage(e, "Failed to load files.");
  }
  filesLoading = false;
  drawFiles();
}

let linkedFileId: string | null = null;
let shownFileId: string | null = null;

export const linkedFileShown = (): string | null => shownFileId;

export function openFileById(id: string): void {
  linkedFileId = id;
}

function openOnItsOwn(href: string): void {
  const opened = window.open(href, "_blank");
  if (opened) opened.opener = null;
  else window.location.assign(href);
}

export function openFileLink(id: string, link: string): void {
  void api<FileItem>(`/api/files/${encodeURIComponent(id)}`).then(
    (file) => {
      const href = fileContentUrl(file.id, file.name);
      if (!openFilePreview(file.name, href, file.mimetype)) openOnItsOwn(href);
    },
    (error: unknown) => {
      reportHandledError("web:file_link", error);
      window.location.assign(link);
    },
  );
}

async function openLinkedFile(): Promise<void> {
  const id = linkedFileId;
  linkedFileId = null;
  shownFileId = id;
  if (!id) return;
  try {
    const file = await api<FileItem>(`/api/files/${encodeURIComponent(id)}`);
    if (!file.openable) throw new ApiError("not_found", 404);
    if (appState.currentView !== "files") return;
    const row = fileRows.find((f) => f.id === id) ?? { ...file, source: null };
    if (!showFile(row, [row])) {
      shownFileId = null;
      openOnItsOwn(fileContentUrl(file.id, file.name));
    }
  } catch (e) {
    shownFileId = null;
    filesNotice =
      e instanceof ApiError && e.status === 404
        ? "That file doesn't exist or you can't open it."
        : errMessage(e, "Couldn't open that file.");
    drawFiles();
  }
}

export async function renderFiles(): Promise<void> {
  if (appState.currentView !== "files") return;
  void openLinkedFile();
  if (scopedSession.active) {
    if (filesScope !== scopedSession.active.scopeId) {
      filesScope = scopedSession.active.scopeId;
      fileRows = [];
      filesNextCursor = null;
    }
    contextsState.selected = null;
  } else if (contextsState.selected) {
    filesScope = contextsState.selected;
    fileRows = [];
    filesNextCursor = null;
    contextsState.selected = null;
  } else if (filesScope) {
    filesScope = null;
    fileRows = [];
    filesNextCursor = null;
  }
  const seq = appState.viewRenderSeq;
  filesNotice = "";
  filesSaid = "";
  filesNextCursor = null;
  await loadFiles(seq);
}
