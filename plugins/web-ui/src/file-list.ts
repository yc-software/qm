import { startOfDay, subDays } from "date-fns";
import { fileKind, isCode, type FileKind } from "./file-open.ts";
import { fileExtension } from "./media-layout.ts";
import { recencyGroup } from "./session-list.ts";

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
  ["pdf", "pdf"],
]);

export function fileLook(name: string, mimetype: string): FileLook {
  const kind = fileKind(name, mimetype);
  if (kind === "text") return isCode(name) ? "code" : "text";
  if (kind) return KIND_LOOK[kind];
  return LOOK_BY_EXTENSION.get(fileExtension(name)) ?? "other";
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
  const recent = recencyGroup(createdAt, now);
  if (recent !== "Older") return recent;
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

export function mergeFileRows<T extends { id: string }>(held: readonly T[], rows: readonly T[]): T[] {
  const byId = new Map(held.map((file) => [file.id, file]));
  for (const row of rows) byId.set(row.id, row);
  return [...byId.values()];
}
