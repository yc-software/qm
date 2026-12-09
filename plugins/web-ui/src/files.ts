import "./files.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { CircleAlert, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { contextsState, ensureContexts, personalScopeId, scopeTitle } from "./contexts";
import type { PersonaView } from "./bot-types";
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
import { droppedFiles, saveFileText, uploadFile, type FileUpload } from "./file-upload";
import { carriesFiles } from "./folder-drop";
import { icon } from "./icons";
import { listBackLink, listGroupsTpl, listPageHeadTpl } from "./list-page";
import { browserRenderableImage } from "./media-layout";
import { personaById, personaEditable, viewPersona } from "./personas";
import { appState, syncUrlFromState } from "./shell";
import { brandName, formatBytes } from "./ui";
import { isTouch } from "./viewport";

const PAGE_SIZE = 60;
const SOURCES: readonly FileSource[] = ["made", "added", "shared"];

let fileRows: FileRow[] = [];
let filesNotice = "";
let filesSaid = "";
let filesScope: string | null = null;
let filesOwner: string | null = null;
let wantedOwner: string | null = null;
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

function personaIdOf(scope: string | null): string | null {
  if (!scope?.startsWith("persona:")) return null;
  const id = scope.slice("persona:".length);
  return id.trim() ? id : null;
}

function filePlace(f: FileItem): string | null {
  const scope = fileScope(f);
  if (filesScope || filesOwner || !scope || scope === personalScopeId()) return null;
  const botId = personaIdOf(scope);
  return botId ? (personaById(botId)?.name ?? "Bot") : scopeTitle(scope);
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
    class="cron-filter-chip ${on ? "active" : ""}"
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
  return html`<div class="cron-list-controls files-facets" role="group" aria-label="Filter files">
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
    return html`<div class="empty compact">
      No files match these filters.
      <button class="btn" type="button" @click=${() => setFilters({ query: "", facet: null, source: null })}>
        Show all files
      </button>
    </div>`;
  const bot = personaFor(uploadScope());
  if (!canAdd()) return html`<div class="empty compact">${bot?.name ?? "This bot"} has no files yet.</div>`;
  return html`<button class="files-empty" type="button" @click=${pickFiles}>
    <span class="files-fan" aria-hidden="true"><i></i><i></i><i></i></span>
    <strong>Nothing here yet</strong>
    <span
      >${isTouch() ? "Tap to choose files." : "Drop files or folders here, or click to choose."}
      ${
        bot
          ? `Everyone who can chat with ${bot.name} can open these.`
          : `Whatever ${brandName()} makes for you lands here too.`
      }</span
    >
  </button>`;
}

function tilesTpl(files: readonly FileRow[]): TemplateResult {
  return html`<div class="files-grid">
    ${repeat(
      files,
      (f) => f.id,
      (f) => fileTile(f, { place: filePlace(f), fresh: freshFiles.has(f.id), onOpen: openFile, redraw: drawFiles }),
    )}
  </div>`;
}

function uploadScope(): string | null {
  return filesOwner ?? filesScope ?? personalScopeId();
}

function personaFor(scope: string | null): PersonaView | undefined {
  const id = personaIdOf(scope);
  return id ? personaById(id) : undefined;
}

function ownerBot(): PersonaView | undefined {
  return personaFor(filesOwner);
}

function canAdd(): boolean {
  const id = personaIdOf(uploadScope());
  return !id || personaEditable(id);
}

function sheetTpl(visible: FileRow[], filtered: boolean): TemplateResult {
  const adding = uploads.filter((upload) => upload.scope === uploadScope());
  if (filesLoading && !fileRows.length && !adding.length)
    return html`<section class="list-groups" aria-label="Loading files" aria-busy="true">${ghostTiles(8)}</section>`;
  if (!adding.length && !visible.length) return emptyTpl(filtered);
  const uploading = adding.length
    ? [
        {
          label: "Adding",
          body: html`<div class="files-grid">
            ${repeat(
              adding,
              (upload) => upload.key,
              (upload) => uploadTile(upload),
            )}
          </div>`,
        },
      ]
    : [];
  return listGroupsTpl([
    ...uploading,
    ...shelveFiles(visible, Date.now()).map(([label, files]) => ({ label, body: tilesTpl(files) })),
  ]);
}

export function drawFiles(): void {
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
  const bot = ownerBot();
  render(
    html`
      ${bot ? html`<div class="files-back">${listBackLink(bot.name, () => viewPersona(bot.id))}</div>` : nothing}
      ${listPageHeadTpl({
        title: "Files",
        ...(canAdd() ? { action: { label: "Add files", onClick: pickFiles } } : {}),
        search: {
          value: filesFilters.query,
          placeholder: "Search files…",
          onInput: (query) => setFilters({ query }),
        },
      })}
      ${facetsTpl()}
      ${
        filesNotice
          ? html`<div class="action-notice files-notice" role="alert">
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
  const facts = (row: FileRow) => ({ size: row.sizeBytes, detail: `${formatBytes(row.sizeBytes)} · ${fileNote(row)}` });
  const preview: PreviewFile = { name: f.name, href: fileContentUrl(f.id, f.name), mimetype: f.mimetype, ...facts(f) };
  const save = async (text: string, etag: string): Promise<string> => {
    const saved = await saveFileText(f.id, text, etag);
    if (saved.file) {
      const row = { ...saved.file, source: f.source };
      Object.assign(preview, facts(row));
      try {
        mergeRows([row]);
        drawFiles();
      } catch (err) {
        reportHandledError("web:file_list_refresh", err);
      }
    }
    return saved.etag;
  };
  preview.editing = async () => {
    try {
      const { editable } = f.editable === undefined ? await api<FileItem>(`/api/files/${encodeURIComponent(f.id)}`) : f;
      return editable ? save : null;
    } catch (err) {
      reportHandledError("web:file_editable", err);
      return null;
    }
  };
  return preview;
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

async function refreshFirstPage(added: number): Promise<void> {
  if (added >= PAGE_SIZE) return loadFiles(appState.viewRenderSeq);
  const requestSeq = filesRequestSeq;
  try {
    const page = await fetchFilePage();
    if (requestSeq !== filesRequestSeq) return;
    if (!fileRows.length) filesNextCursor = page.nextCursor;
    mergeRows(page.rows);
  } catch (e) {
    if (requestSeq === filesRequestSeq)
      filesNotice = [filesNotice, errMessage(e, "Failed to load files.")].filter(Boolean).join(" ");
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
      swallow("web:file_upload", e);
      uploads = uploads.filter((u) => u !== next);
      if (next.picture) URL.revokeObjectURL(next.picture);
      troubles.push(`Couldn't add "${next.file.name}": ${errMessage(e, "Upload failed.")}`);
    }
  }
  const failed = troubles.length;
  uploadsRunning = false;
  if (failed)
    filesNotice = [filesNotice, added ? `Added ${added} of ${added + failed}.` : "", ...troubles]
      .filter(Boolean)
      .join(" ");
  filesSaid = added ? `Added ${added} ${added === 1 ? "file" : "files"}.` : "";
  if (!added) return drawFiles();
  await refreshFirstPage(added);
  freshFiles = new Set(fileRows.filter((f) => !known.has(f.id)).map((f) => f.id));
  drawFiles();
  filesHost?.scrollTo({ top: 0, behavior: "smooth" });
}

function addFiles(
  files: readonly globalThis.File[],
  troubles: readonly string[] = [],
  scope: string | null = uploadScope(),
): void {
  filesNotice = [uploadsRunning ? filesNotice : "", ...troubles].filter(Boolean).join(" ");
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
  if (canAdd() && e.type === "dragenter") filesDrag.enter(e);
}

function onFileDrop(e: DragEvent): void {
  if (!carriesFiles(e.dataTransfer)) return;
  e.preventDefault();
  e.stopPropagation();
  filesDrag.reset();
  if (!canAdd()) return;
  const scope = uploadScope();
  void droppedFiles(e.dataTransfer).then(({ files, troubles }) => addFiles(files, troubles, scope));
}

function onFilesPaste(e: ClipboardEvent): void {
  if (!canAdd() || !filesHost?.isConnected) return;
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
  if (filesOwner) q.set("owner", filesOwner);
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

export function openFilesOwnedBy(owner: string | null): void {
  wantedOwner = personaIdOf(owner) ? owner : null;
}

export function filesOwnerShown(): string | null {
  return filesOwner;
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
    const row = { ...(fileRows.find((f) => f.id === id) ?? { ...file, source: null }), editable: file.editable };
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
  if (wantedOwner || contextsState.selected || filesOwner || filesScope) {
    const ownerChanged = wantedOwner !== filesOwner;
    filesScope = wantedOwner ? null : contextsState.selected;
    filesOwner = wantedOwner;
    wantedOwner = null;
    contextsState.selected = null;
    if (ownerChanged) filesFilters = { query: "", facet: null, source: null };
    fileRows = [];
    filesNextCursor = null;
    syncUrlFromState();
  }
  const seq = appState.viewRenderSeq;
  filesNotice = "";
  filesSaid = "";
  filesNextCursor = null;
  await loadFiles(seq);
}
