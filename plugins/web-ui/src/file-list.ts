import { filePreviewKind } from "./file-open.ts";
import { mediaKind } from "./media-layout.ts";

export interface FileItem {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
  direction: "in" | "out";
  createdAt: number;
  createdInScope?: string;
  ownerScopeId?: string;
  openable: boolean;
}

export type FileSource = "made" | "added" | "shared";

export interface FileRow extends FileItem {
  source: FileSource;
}

export type FileLook =
  | "image"
  | "video"
  | "audio"
  | "prose"
  | "table"
  | "code"
  | "text"
  | "pdf"
  | "doc"
  | "sheet"
  | "slides"
  | "archive"
  | "other";

export type FileFacet = "image" | "document" | "data" | "code" | "media" | "other";

export const FILE_FACETS: ReadonlyArray<[FileFacet, string]> = [
  ["image", "Images"],
  ["document", "Documents"],
  ["data", "Data"],
  ["code", "Code"],
  ["media", "Audio & video"],
  ["other", "Other"],
];

const FACET_OF: Record<FileLook, FileFacet> = {
  image: "image",
  video: "media",
  audio: "media",
  prose: "document",
  text: "document",
  pdf: "document",
  doc: "document",
  slides: "document",
  table: "data",
  sheet: "data",
  code: "code",
  archive: "other",
  other: "other",
};

const PLAIN_TEXT = /\.(?:txt|text|log)$/;

export function fileLook(name: string, mimetype: string): FileLook {
  const file = name.toLowerCase();
  const mime = mimetype.split(";", 1)[0]!.trim().toLowerCase();
  const media = mediaKind(file, mime);
  if (media) return media;
  if (mime === "image/svg+xml" || file.endsWith(".svg")) return "image";
  if (mime.includes("pdf") || file.endsWith(".pdf")) return "pdf";
  const preview = filePreviewKind(file, mime);
  if (preview === "markdown" || preview === "html") return "prose";
  if (preview === "csv" || preview === "tsv") return "table";
  if (preview === "text")
    return PLAIN_TEXT.test(file) || (mime === "text/plain" && !/\.\w+$/.test(file)) ? "text" : "code";
  if (/(?:spreadsheet|excel)/.test(mime) || /\.(?:xls|xlsx|ods|numbers)$/.test(file)) return "sheet";
  if (/(?:presentation|powerpoint)/.test(mime) || /\.(?:ppt|pptx|key|odp)$/.test(file)) return "slides";
  if (/(?:msword|wordprocessing|opendocument\.text|rtf)/.test(mime) || /\.(?:doc|docx|odt|rtf|pages)$/.test(file))
    return "doc";
  if (/(?:zip|archive|compressed|tar|gzip)/.test(mime) || /\.(?:zip|tar|gz|tgz|rar|7z)$/.test(file)) return "archive";
  return "other";
}

export function fileFacet(look: FileLook): FileFacet {
  return FACET_OF[look];
}

export function fileBadge(name: string): string {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return /^[a-z0-9]{1,5}$/i.test(extension) ? extension.toUpperCase() : "FILE";
}

export interface FileFilters {
  query: string;
  facet: FileFacet | null;
  source: FileSource | null;
}

export function fileListNeedsAllPages(filters: FileFilters): boolean {
  return Boolean(filters.query.trim()) || filters.facet !== null || filters.source !== null;
}

export function fileMatches(file: FileRow, filters: FileFilters, scopeName: string): boolean {
  if (filters.source && file.source !== filters.source) return false;
  if (filters.facet && fileFacet(fileLook(file.name, file.mimetype)) !== filters.facet) return false;
  const words = filters.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = `${file.name} ${file.mimetype} ${scopeName}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

const DAY = 86_400_000;

function startOfDay(at: number): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

export function fileIsRecent(createdAt: number, now: number): boolean {
  return createdAt >= startOfDay(now) - 6 * DAY;
}

export function fileShelf(createdAt: number, now: number): string {
  if (createdAt >= startOfDay(now)) return "Today";
  if (fileIsRecent(createdAt, now)) return "This week";
  const made = new Date(createdAt);
  const month = made.toLocaleDateString(undefined, { month: "long" });
  return made.getFullYear() === new Date(now).getFullYear() ? month : `${month} ${made.getFullYear()}`;
}

export function shelveFiles<T extends { createdAt: number }>(files: readonly T[], now: number): Array<[string, T[]]> {
  const shelves = new Map<string, T[]>();
  for (const file of files) {
    const label = fileShelf(file.createdAt, now);
    const shelf = shelves.get(label);
    if (shelf) shelf.push(file);
    else shelves.set(label, [file]);
  }
  return [...shelves];
}

export interface SheetPeek {
  title: string;
  lines: string[];
  cells: string[][];
}

const PEEK_LINES = 14;
const PEEK_ROWS = 8;
const PEEK_COLUMNS = 3;

function proseLines(text: string, html: boolean): string[] {
  const plain = html
    ? text
        .replace(/<(script|style|head)\b[\s\S]*?(?:<\/\1>|$)/gi, " ")
        .replace(/<\/(?:p|div|h\d|li|tr|section|article|header)>|<br\s*\/?>/gi, "\n")
        .replace(/<[^>]*>?/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
    : text
        .replace(/^---\n[\s\S]*?\n---\n/, "")
        .replace(/^[ \t]*(?:```.*|\|?[ \t:|-]+\|?)[ \t]*$/gm, "")
        .replace(/[ \t]*\|[ \t]*/g, "  ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^ {0,3}(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "")
        .replace(/[*`~]+|(?<![a-z0-9])_+|_+(?![a-z0-9])/gi, "");
  return plain
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function rowCells(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (quoted && char === '"' && line[at + 1] === '"') {
      cell += char;
      at++;
    } else if (char === '"' && (quoted || !cell)) quoted = !quoted;
    else if (char === delimiter && !quoted) {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  return [...cells, cell].map((value) => value.trim());
}

function tableCells(text: string, delimiter: string): string[][] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .slice(0, PEEK_ROWS)
    .map((line) => rowCells(line, delimiter).slice(0, PEEK_COLUMNS));
}

export function sheetPeek(look: FileLook, name: string, text: string): SheetPeek {
  const body = text.replace(/\r\n?/g, "\n").replace(/\uFFFD+$/, "");
  if (look === "table") return { title: "", lines: [], cells: tableCells(body, /\.tsv$/i.test(name) ? "\t" : ",") };
  if (look === "prose") {
    const html = /\.html?$/i.test(name);
    const lines = proseLines(body, html);
    return { title: lines[0] ?? "", lines: lines.slice(1, PEEK_LINES), cells: [] };
  }
  return {
    title: "",
    lines: body
      .replace(/^\n+/, "")
      .replace(/\n{3,}/g, "\n\n")
      .split("\n")
      .slice(0, PEEK_LINES + 4)
      .map((line) => line.replace(/\t/g, "  ").slice(0, 80)),
    cells: [],
  };
}
