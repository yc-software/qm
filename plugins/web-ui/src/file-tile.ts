import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Download } from "lucide";
import { swallow } from "../../chassis/src/errors";
import { fileContentUrl, webFetch } from "./core-bridge";
import {
  fileBadge,
  fileIsRecent,
  fileLook,
  shelveFiles,
  type FileLook,
  type FileRow,
  type FileSource,
} from "./file-list";
import { fileKind, filePreviewKind, openFilePreviews, type PreviewFile, type TextKind } from "./file-open";
import { sheetPeek, type SheetPeek } from "./file-peek";
import { icon } from "./icons";
import { listGroupsTpl } from "./list-page";
import { videoThumb } from "./media";
import { formatDuration } from "./media-layout";
import type { FileUpload } from "./file-upload";
import { tip } from "./tooltip";
import { brandName, formatBytes, relTime } from "./ui";

const WAVE_BARS = 28;
const PEEK_BYTES = 16_384;

type Peek = SheetPeek | "pending" | "missing";

interface PeekFile {
  id: string;
  name: string;
  mimetype: string;
}

const peeks = new Map<string, Peek>();
const seenVideos = new Set<string>();
const blankPictures = new Set<string>();
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
let peekWatch: IntersectionObserver | null = null;
let peekRoot: HTMLElement | null = null;
let peekFiles = new Map<string, PeekFile>();
let onPeek: () => void = () => {};
let peekDraw: ReturnType<typeof setTimeout> | null = null;

function drawPeeks(): void {
  peekDraw ??= setTimeout(() => {
    peekDraw = null;
    onPeek();
  }, 30);
}

async function loadPeek(file: PeekFile, kind: TextKind): Promise<void> {
  peeks.set(file.id, "pending");
  try {
    const response = await webFetch(fileContentUrl(file.id, file.name), {
      headers: { range: `bytes=0-${PEEK_BYTES - 1}` },
    });
    if (!response.ok) throw new Error(`File ${file.id} peek returned ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, PEEK_BYTES);
    const peek = await sheetPeek(kind, new TextDecoder().decode(bytes, { stream: true }));
    peeks.set(file.id, peek.title || peek.lines.length || peek.cells.length ? peek : "missing");
  } catch (error) {
    swallow("web:file_peek", error);
    peeks.set(file.id, "missing");
  }
  drawPeeks();
}

export function watchFilePeeks(root: HTMLElement, files: readonly PeekFile[], redraw: () => void): void {
  onPeek = redraw;
  peekFiles = new Map(files.map((file) => [file.id, file]));
  for (const id of seenVideos) if (!peekFiles.has(id)) seenVideos.delete(id);
  if (typeof IntersectionObserver === "undefined") return;
  if (peekRoot !== root) {
    peekWatch?.disconnect();
    peekRoot = root;
    peekWatch = new IntersectionObserver(
      (entries, watch) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          watch.unobserve(entry.target);
          const file = peekFiles.get((entry.target as HTMLElement).dataset.file ?? "");
          const kind = file && filePreviewKind(file.name, file.mimetype);
          if (file && kind && !peeks.has(file.id)) void loadPeek(file, kind);
          if (file && (entry.target as HTMLElement).dataset.video !== undefined) {
            seenVideos.add(file.id);
            drawPeeks();
          }
        }
      },
      { root, rootMargin: "50% 0px" },
    );
  }
  for (const tile of root.querySelectorAll<HTMLElement>(".file-tile[data-peek], .file-tile[data-video]")) {
    if (!peeks.has(tile.dataset.file ?? "")) peekWatch!.observe(tile);
  }
}

function wave(seed: string): TemplateResult {
  let state = [...seed].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9973, 7);
  const bars = Array.from({ length: WAVE_BARS }, (_, at) => {
    state = (state * 73 + 41) % 9973;
    const swell = Math.sin((at / (WAVE_BARS - 1)) * Math.PI);
    return Math.round(18 + swell * 42 + (state % 40));
  });
  return html`<span class="file-peek-wave">${bars.map((height) => html`<i style=${`height:${height}%`}></i>`)}</span>`;
}

function unbroken(title: string): string {
  let kept = title;
  for (const dash of ["—", "–", "-"]) kept = kept.replaceAll(` ${dash} `, `\u00A0${dash} `);
  return kept.replaceAll("-", "\u2011");
}

function cover(name: string, look: FileLook): TemplateResult {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const words = stem.includes(" ") ? stem : stem.replaceAll("_", " ").replaceAll("-", " ");
  const title = html`<strong>${unbroken(words.charAt(0).toUpperCase() + words.slice(1))}</strong>`;
  if (look === "slides") return html`<span class="file-peek-cover file-peek-slide">${title}</span>`;
  if (look === "audio") return html`<span class="file-peek-cover">${title}${wave(name)}</span>`;
  if (look === "archive") return html`<span class="file-peek-cover">${title}<span class="file-peek-zip"></span></span>`;
  if (look === "sheet") return html`<span class="file-peek-cover">${title}<span class="file-peek-cells"></span></span>`;
  return html`<span class="file-peek-cover">${title}</span>`;
}

function sheetBody(peek: SheetPeek, look: FileLook): TemplateResult {
  if (peek.cells.length) {
    const columns = Math.max(...peek.cells.map((row) => row.length));
    return html`<span class="file-peek-table" style=${`--columns:${columns - 1}`}
      >${peek.cells.flatMap((row, line) =>
        Array.from({ length: columns }, (_, at) => html`<span class=${line ? "" : "head"}>${row[at] ?? ""}</span>`),
      )}</span
    >`;
  }
  if (look === "prose")
    return html`<strong class="file-peek-title">${unbroken(peek.title)}</strong>${peek.lines.map(
        (line) => html`<span class="file-peek-line">${line}</span>`,
      )}`;
  return html`<span class="file-peek-code">${peek.lines.join("\n")}</span>`;
}

function sheet(name: string, look: FileLook, sizeBytes: number, peek: Peek = "pending"): TemplateResult {
  const bound = peek === "missing" || !["prose", "table", "code", "text"].includes(look);
  const page = typeof peek === "string" ? nothing : sheetBody(peek, look);
  const brief = typeof peek !== "string" && !peek.cells.length && peek.lines.join("").length + peek.title.length < 90;
  return html`<span class="file-sheet ${bound ? "bound" : ""}"
      ><span class="file-sheet-page ${brief ? "brief" : ""}">${bound ? cover(name, look) : page}</span></span
    ><span class="file-tile-lip"><b>${fileBadge(name)}</b><span>${formatBytes(sizeBytes)}</span></span>`;
}

function showLength(event: Event): void {
  const video = event.currentTarget as HTMLVideoElement;
  const length = video.parentElement?.querySelector(".file-tile-length");
  if (length && Number.isFinite(video.duration)) length.textContent = formatDuration(video.duration);
}

function tileView(file: FileRow, look: FileLook, redraw: () => void): TemplateResult {
  const src = fileContentUrl(file.id, file.name);
  if (file.openable && look === "image" && !blankPictures.has(file.id))
    return html`<img
      class="file-tile-picture ${fileKind(file.name, file.mimetype) === "picture" ? "whole" : ""}"
      src=${src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable="false"
      @load=${(event: Event) => {
        const picture = event.currentTarget as HTMLImageElement;
        picture.classList.toggle("tall", picture.naturalWidth < picture.naturalHeight * 1.2);
      }}
      @error=${() => {
        swallow("web:file_tile_image", new Error(`File ${file.id} image failed to load`));
        blankPictures.add(file.id);
        redraw();
      }}
    />`;
  if (file.openable && look === "video" && seenVideos.has(file.id))
    return html`${videoThumb(src, "file-tile-play", undefined, showLength)}<span class="file-tile-length"></span>`;
  return sheet(file.name, look, file.sizeBytes, file.openable ? peeks.get(file.id) : "missing");
}

function fileWhen(createdAt: number): string {
  if (fileIsRecent(createdAt, Date.now())) return relTime(createdAt);
  const made = new Date(createdAt);
  return (made.getFullYear() === new Date().getFullYear() ? dayFormat : yearFormat).format(made);
}

export function fileSourceLabel(source: FileSource | null): string {
  if (!source) return "";
  if (source === "made") return `Made by ${brandName()}`;
  return source === "shared" ? "Shared with you" : "Added";
}

function fileProvenance(file: FileRow, place: string | null): string {
  const source = fileSourceLabel(file.source);
  if (!place) return source;
  return source ? `${source} in ${place}` : place;
}

interface TileOptions {
  place: string | null;
  fresh: boolean;
  onOpen: (event: MouseEvent, file: FileRow) => void;
  redraw: () => void;
}

export function fileTile(file: FileRow, options: TileOptions): TemplateResult {
  const look = fileLook(file.name, file.mimetype);
  const src = fileContentUrl(file.id, file.name);
  const facts = [fileWhen(file.createdAt), options.place].filter(Boolean);
  const caption = html`<span class="file-tile-view">${tileView(file, look, options.redraw)}</span
    ><span class="file-tile-name" dir="auto">${file.name}</span
    ><span class="file-tile-meta">${file.openable ? facts.join(" · ") : "Unavailable"}</span>`;
  const source = fileProvenance(file, options.place);
  const label = `${file.name}, ${source}, ${formatBytes(file.sizeBytes)}`;
  if (!file.openable)
    return html`<div class="file-tile-slot">
      <article class="file-tile look-${look} unavailable" aria-label=${label}>${caption}</article>
    </div>`;
  return html`<div class="file-tile-slot ${options.fresh ? "fresh" : ""}">
    <a
      class="file-tile look-${look}"
      href=${src}
      target="_blank"
      rel="noreferrer"
      data-file=${file.id}
      ?data-peek=${filePreviewKind(file.name, file.mimetype) !== null}
      ?data-video=${file.openable && look === "video" && !seenVideos.has(file.id)}
      aria-label=${label}
      title=${`${file.name}\n${source} · ${formatBytes(file.sizeBytes)}`}
      @click=${(event: MouseEvent) => options.onOpen(event, file)}
      >${caption}</a
    ><a class="file-tile-save" href=${src} download=${file.name} aria-label="Download ${file.name}" ${tip("Download")}
      >${icon(Download, 15)}</a
    >
  </div>`;
}

const UPLOAD_SAYS: Record<FileUpload["state"], string> = {
  waiting: "Waiting…",
  sending: "Adding…",
};

function uploadTile(upload: FileUpload): TemplateResult {
  const look = fileLook(upload.file.name, upload.file.type);
  return html`<div class="file-tile-slot">
    <article class="file-tile look-${look} uploading ${upload.state}" aria-label="Adding ${upload.file.name}">
      <span class="file-tile-view"
        >${
          upload.picture
            ? html`<img class="file-tile-picture" src=${upload.picture} alt="" draggable="false" />`
            : sheet(upload.file.name, look, upload.file.size, "missing")
        }<span class="file-tile-progress" aria-hidden="true"></span></span
      ><span class="file-tile-name" dir="auto">${upload.file.name}</span
      ><span class="file-tile-meta">${UPLOAD_SAYS[upload.state]}</span>
    </article>
  </div>`;
}

export function fileSheet<T extends FileRow>(sheet: {
  loading: boolean;
  adding: readonly FileUpload[];
  files: readonly T[];
  empty: () => TemplateResult | typeof nothing;
  tile: (file: T) => TemplateResult;
}): TemplateResult | typeof nothing {
  if (sheet.loading && !sheet.adding.length)
    return html`<section class="list-groups" aria-label="Loading files" aria-busy="true">${ghostTiles(8)}</section>`;
  if (!sheet.adding.length && !sheet.files.length) return sheet.empty();
  const grid = (tiles: unknown): TemplateResult => html`<div class="files-grid">${tiles}</div>`;
  return listGroupsTpl([
    ...(sheet.adding.length
      ? [
          {
            label: "Adding",
            body: grid(
              repeat(
                sheet.adding,
                (upload) => upload.key,
                (upload) => uploadTile(upload),
              ),
            ),
          },
        ]
      : []),
    ...shelveFiles(sheet.files, Date.now()).map(([label, files]) => ({
      label,
      body: grid(
        repeat(
          files,
          (file) => file.id,
          (file) => sheet.tile(file),
        ),
      ),
    })),
  ]);
}

export function filePreview(file: FileRow, place: string | null): PreviewFile {
  const note = [fileProvenance(file, place), fileWhen(file.createdAt)].filter(Boolean).join(" · ");
  return {
    name: file.name,
    href: fileContentUrl(file.id, file.name),
    mimetype: file.mimetype,
    size: file.sizeBytes,
    detail: `${formatBytes(file.sizeBytes)} · ${note}`,
  };
}

export function showFileTile<T extends FileRow>(
  root: HTMLElement | null,
  file: T,
  among: readonly T[],
  preview: (file: T) => PreviewFile,
  onShow?: (shown: T | null) => void,
): boolean {
  const rows = among.includes(file) ? among.filter((f) => f.openable) : [file];
  const tileOf = (shown: T): HTMLElement | null => (root ? fileTileOf(root, shown.id) : null);
  let last: T | null = null;
  return openFilePreviews(rows.map(preview), rows.indexOf(file), {
    originOf: (index) => tileOf(rows[index]!)?.querySelector(".file-tile-view") ?? null,
    onShow: (index) => {
      const shown = index === null ? null : rows[index]!;
      onShow?.(shown);
      const tile = shown || !last ? null : tileOf(last);
      tile?.focus({ preventScroll: true });
      tile?.scrollIntoView({ block: "nearest" });
      last = shown;
    },
  });
}

export const fileDropVeil = (): TemplateResult =>
  html`<div class="files-drop" aria-hidden="true">
    <div class="files-drop-frame">
      <span class="files-fan"><i></i><i></i><i></i></span>
      <strong>Drop to add</strong>
      <span>Folders arrive as a zip.</span>
    </div>
  </div>`;

export const isPlainKey = (event: KeyboardEvent): boolean =>
  !(event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey);

export function fileTileKey(root: HTMLElement, event: KeyboardEvent): boolean {
  const tile = isPlainKey(event) ? (event.target as HTMLElement).closest<HTMLElement>("a.file-tile") : null;
  if (!tile) return false;
  if (event.key === " ") {
    event.preventDefault();
    tile.click();
    return true;
  }
  if (!event.key.startsWith("Arrow")) return false;
  const next = neighbourTile(root, tile, event.key);
  if (next) {
    event.preventDefault();
    next.focus();
  }
  return true;
}

function fileTileOf(root: HTMLElement, id: string): HTMLElement | null {
  return (
    [...root.querySelectorAll<HTMLElement>(".file-tile[data-file]")].find((tile) => tile.dataset.file === id) ?? null
  );
}

function neighbourTile(root: HTMLElement, from: HTMLElement, key: string): HTMLElement | null {
  const tiles = [...root.querySelectorAll<HTMLElement>("a.file-tile")];
  const at = tiles.indexOf(from);
  if (key === "ArrowLeft" || key === "ArrowRight") return tiles[at + (key === "ArrowLeft" ? -1 : 1)] ?? null;
  const here = from.getBoundingClientRect();
  const down = key === "ArrowDown";
  const rows = (down ? tiles.slice(at + 1) : tiles.slice(0, at).reverse())
    .map((tile) => ({ tile, rect: tile.getBoundingClientRect() }))
    .filter(({ rect }) => (down ? rect.top > here.top + 4 : rect.top < here.top - 4));
  const row = rows[0]?.rect.top;
  if (row === undefined) return null;
  return rows
    .filter(({ rect }) => Math.abs(rect.top - row) < 4)
    .reduce((best, next) => (Math.abs(next.rect.left - here.left) < Math.abs(best.rect.left - here.left) ? next : best))
    .tile;
}

function ghostTiles(count: number): TemplateResult {
  return html`<div class="files-grid" aria-hidden="true">
    ${Array.from(
      { length: count },
      () =>
        html`<div class="file-tile-slot">
          <span class="file-tile ghost"
            ><span class="file-tile-view"></span><span class="file-tile-name">&nbsp;</span
            ><span class="file-tile-meta">&nbsp;</span></span
          >
        </div>`,
    )}
  </div>`;
}
