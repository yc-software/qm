import { html, nothing, type TemplateResult } from "lit";
import { Download, Play } from "lucide";
import { fileContentUrl, webFetch } from "./core-bridge";
import {
  fileBadge,
  fileIsRecent,
  fileLook,
  sheetPeek,
  type FileLook,
  type FileRow,
  type FileSource,
  type SheetPeek,
} from "./file-list";
import { icon } from "./icons";
import { formatDuration } from "./media-layout";
import { tip } from "./tooltip";
import { brandName, formatBytes, relTime } from "./ui";

const PEEK_BYTES = 2048;
const PEEK_LOOKS: ReadonlySet<FileLook> = new Set(["prose", "table", "code", "text"]);
const WAVE_BARS = 28;

type Peek = SheetPeek | "pending" | "missing";

const peeks = new Map<string, Peek>();
const blankPictures = new Set<string>();
let peekWatch: IntersectionObserver | null = null;
let peekRoot: HTMLElement | null = null;
let peekFiles = new Map<string, FileRow>();
let onPeek: () => void = () => {};
let peekDraw: ReturnType<typeof setTimeout> | null = null;

function drawPeeks(): void {
  peekDraw ??= setTimeout(() => {
    peekDraw = null;
    onPeek();
  }, 30);
}

async function loadPeek(file: FileRow, look: FileLook): Promise<void> {
  peeks.set(file.id, "pending");
  try {
    const response = await webFetch(fileContentUrl(file.id, file.name), {
      headers: { range: `bytes=0-${PEEK_BYTES - 1}` },
    });
    if (!response.ok) throw new Error(String(response.status));
    const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, PEEK_BYTES);
    peeks.set(file.id, sheetPeek(look, file.name, new TextDecoder().decode(bytes)));
  } catch {
    peeks.set(file.id, "missing");
  }
  drawPeeks();
}

export function watchFilePeeks(root: HTMLElement, files: readonly FileRow[], redraw: () => void): void {
  onPeek = redraw;
  peekFiles = new Map(files.map((file) => [file.id, file]));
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
          if (file && !peeks.has(file.id)) void loadPeek(file, fileLook(file.name, file.mimetype));
        }
      },
      { root, rootMargin: "50% 0px" },
    );
  }
  for (const tile of root.querySelectorAll<HTMLElement>(".file-tile[data-peek]")) {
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
  return title.replace(/(\w)-(?=\w)/g, "$1\u2011").replace(/ ([—–-]) /g, "\u00A0$1 ");
}

function cover(name: string, look: FileLook): TemplateResult {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const words = /\s/.test(stem) ? stem : stem.replace(/[-_]+/g, " ");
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
  const bound = peek === "missing" || !PEEK_LOOKS.has(look);
  const page = typeof peek === "string" ? nothing : sheetBody(peek, look);
  const brief = typeof peek !== "string" && !peek.cells.length && peek.lines.join("").length + peek.title.length < 90;
  return html`<span class="file-sheet ${bound ? "bound" : ""}"
      ><span class="file-sheet-page ${brief ? "brief" : ""}">${bound ? cover(name, look) : page}</span></span
    ><span class="file-tile-lip"><b>${fileBadge(name)}</b><span>${formatBytes(sizeBytes)}</span></span>`;
}

function tileVideo(src: string): TemplateResult {
  return html`<video
      src=${`${src}#t=0.001`}
      preload="metadata"
      muted
      playsinline
      tabindex="-1"
      @loadedmetadata=${(event: Event) => {
        const video = event.currentTarget as HTMLVideoElement;
        const length = video.parentElement?.querySelector(".file-tile-length");
        if (length && Number.isFinite(video.duration)) length.textContent = formatDuration(video.duration);
      }}
    ></video
    ><span class="file-tile-play">${icon(Play, 14)}</span><span class="file-tile-length"></span>`;
}

function tileView(file: FileRow, look: FileLook): TemplateResult {
  const src = fileContentUrl(file.id, file.name);
  if (file.openable && look === "image" && !blankPictures.has(file.id))
    return html`<img
      class="file-tile-picture ${/\.svg$/i.test(file.name) ? "whole" : ""}"
      src=${src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable="false"
      @load=${(event: Event) => {
        const picture = event.currentTarget as HTMLImageElement;
        const shape = picture.naturalWidth / picture.naturalHeight;
        if (shape > 2.4) picture.classList.add("whole");
        if (shape < 1.2) picture.classList.add("tall");
      }}
      @error=${() => {
        blankPictures.add(file.id);
        drawPeeks();
      }}
    />`;
  if (file.openable && look === "video") return tileVideo(src);
  return sheet(file.name, look, file.sizeBytes, file.openable ? peeks.get(file.id) : "missing");
}

export function fileWhen(createdAt: number, now = Date.now()): string {
  if (fileIsRecent(createdAt, now)) return relTime(createdAt);
  const made = new Date(createdAt);
  return made.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(made.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  });
}

export function fileSourceLabel(source: FileSource): string {
  if (source === "made") return `Made by ${brandName()}`;
  return source === "shared" ? "Shared with you" : "Added by you";
}

interface TileOptions {
  place: string | null;
  fresh: boolean;
  onOpen: (event: MouseEvent, file: FileRow) => void;
}

export function fileTile(file: FileRow, options: TileOptions): TemplateResult {
  const look = fileLook(file.name, file.mimetype);
  const src = fileContentUrl(file.id, file.name);
  const facts = [fileWhen(file.createdAt), options.place].filter(Boolean);
  const caption = html`<span class="file-tile-view">${tileView(file, look)}</span
    ><span class="file-tile-name" dir="auto">${file.name}</span
    ><span class="file-tile-meta">${file.openable ? facts.join(" · ") : "Unavailable"}</span>`;
  const source = `${fileSourceLabel(file.source)}${options.place ? ` in ${options.place}` : ""}`;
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
      ?data-peek=${PEEK_LOOKS.has(look)}
      aria-label=${label}
      title=${`${file.name}\n${source} · ${formatBytes(file.sizeBytes)}`}
      @click=${(event: MouseEvent) => options.onOpen(event, file)}
      >${caption}</a
    ><a class="file-tile-save" href=${src} download=${file.name} aria-label="Download ${file.name}" ${tip("Download")}
      >${icon(Download, 15)}</a
    >
  </div>`;
}

export interface FileUpload {
  key: string;
  file: globalThis.File;
  picture: string | null;
  peek: SheetPeek | "pending";
  state: "waiting" | "sending" | "failed";
}

const UPLOAD_SAYS: Record<FileUpload["state"], string> = {
  waiting: "Waiting…",
  sending: "Adding…",
  failed: "Couldn't add",
};

export async function uploadPeek(file: globalThis.File): Promise<SheetPeek | "pending"> {
  const look = fileLook(file.name, file.type);
  return PEEK_LOOKS.has(look) ? sheetPeek(look, file.name, await file.slice(0, PEEK_BYTES).text()) : "pending";
}

export function uploadTile(upload: FileUpload): TemplateResult {
  const look = fileLook(upload.file.name, upload.file.type);
  return html`<div class="file-tile-slot">
    <article class="file-tile look-${look} uploading ${upload.state}" aria-label="Adding ${upload.file.name}">
      <span class="file-tile-view"
        >${
          upload.picture
            ? html`<img class="file-tile-picture" src=${upload.picture} alt="" draggable="false" />`
            : sheet(upload.file.name, look, upload.file.size, upload.peek)
        }<span class="file-tile-progress" aria-hidden="true"></span></span
      ><span class="file-tile-name" dir="auto">${upload.file.name}</span
      ><span class="file-tile-meta">${UPLOAD_SAYS[upload.state]}</span>
    </article>
  </div>`;
}

export function ghostTiles(count: number): TemplateResult {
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
