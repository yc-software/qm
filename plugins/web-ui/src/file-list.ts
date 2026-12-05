import { startOfDay, subDays } from "date-fns";
import { fileExtension, fileKind, isCode, type FileKind } from "./file-open.ts";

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
  source: FileSource | null;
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

const KIND_LOOK: Record<FileKind, FileLook> = {
  image: "image",
  picture: "image",
  video: "video",
  audio: "audio",
  pdf: "pdf",
  markdown: "prose",
  html: "prose",
  csv: "table",
  tsv: "table",
  text: "code",
};

const LOOK_BY_EXTENSION = new Map<string, FileLook>([
  ...["xls", "xlsx", "ods", "numbers"].map((extension): [string, FileLook] => [extension, "sheet"]),
  ...["ppt", "pptx", "key", "odp"].map((extension): [string, FileLook] => [extension, "slides"]),
  ...["doc", "docx", "odt", "rtf", "pages"].map((extension): [string, FileLook] => [extension, "doc"]),
  ...["zip", "tar", "gz", "tgz", "rar", "7z"].map((extension): [string, FileLook] => [extension, "archive"]),
]);

const LOOK_BY_MIME = new Map<string, FileLook>([
  ["application/vnd.ms-excel", "sheet"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet"],
  ["application/vnd.oasis.opendocument.spreadsheet", "sheet"],
  ["application/vnd.ms-powerpoint", "slides"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides"],
  ["application/vnd.oasis.opendocument.presentation", "slides"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "doc"],
  ["application/vnd.oasis.opendocument.text", "doc"],
  ["application/rtf", "doc"],
  ["application/zip", "archive"],
  ["application/x-zip-compressed", "archive"],
  ["application/x-tar", "archive"],
  ["application/gzip", "archive"],
  ["application/x-gzip", "archive"],
  ["application/x-7z-compressed", "archive"],
  ["application/vnd.rar", "archive"],
  ["application/x-rar-compressed", "archive"],
]);

export function fileLook(name: string, mimetype: string): FileLook {
  const extension = fileExtension(name);
  const mime = mimetype.split(";", 1)[0]!.trim().toLowerCase();
  const kind = fileKind(name, mime);
  if (kind === "text") return isCode(name) ? "code" : "text";
  if (kind) return KIND_LOOK[kind];
  return LOOK_BY_EXTENSION.get(extension) ?? LOOK_BY_MIME.get(mime) ?? "other";
}

export function fileFacet(look: FileLook): FileFacet {
  return FACET_OF[look];
}

export function fileBadge(name: string): string {
  const extension = fileExtension(name);
  return extension && !extension.includes(" ") ? extension.toUpperCase() : "FILE";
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
  const words = filters.query.toLowerCase().split(" ").filter(Boolean);
  if (!words.length) return true;
  const haystack = `${file.name} ${file.mimetype} ${scopeName}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

export function fileIsRecent(createdAt: number, now: number): boolean {
  return createdAt >= subDays(startOfDay(now), 6).getTime();
}

const monthFormat = new Intl.DateTimeFormat(undefined, { month: "long" });

function fileShelf(createdAt: number, now: number): string {
  if (createdAt >= startOfDay(now).getTime()) return "Today";
  if (fileIsRecent(createdAt, now)) return "This week";
  const made = new Date(createdAt);
  const month = monthFormat.format(made);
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
