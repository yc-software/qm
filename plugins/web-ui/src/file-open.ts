import { reportHandledError } from "./browser-errors.ts";
import { baseMime, fileExtension, mediaKind } from "./media-layout.ts";
import { isTouch } from "./viewport.ts";

export type TextKind = "markdown" | "csv" | "tsv" | "html" | "text";

const PLAIN_TEXT = new Set(["txt", "text", "log"]);
const CODE_EXTENSIONS = new Set(
  "json jsonl yaml yml toml ini cfg conf xml css scss less js jsx mjs cjs ts tsx py rb go rs java c h cpp hpp cs swift kt sh bash zsh sql graphql gql vue svelte r lua php pl ex exs erl clj diff patch".split(
    " ",
  ),
);
const CODE_NAMES = new Set(["dockerfile", "makefile", ".gitignore", ".env"]);

export function isCode(name: string): boolean {
  return CODE_EXTENSIONS.has(fileExtension(name)) || CODE_NAMES.has(name.toLowerCase());
}
export type FileKind = TextKind | "image" | "video" | "audio" | "picture" | "pdf";

export function filePreviewKind(name: string, mimetype = ""): TextKind | null {
  const mime = baseMime(mimetype);
  if (/\.(md|markdown)$/i.test(name) || mime === "text/markdown") return "markdown";
  if (/\.tsv$/i.test(name) || mime === "text/tab-separated-values") return "tsv";
  if (/\.csv$/i.test(name) || mime === "text/csv") return "csv";
  if (/\.html?$/i.test(name) || mime === "text/html") return "html";
  if (
    PLAIN_TEXT.has(fileExtension(name)) ||
    isCode(name) ||
    mime.startsWith("text/") ||
    /^application\/(json|[^/]+\+json|yaml|x-yaml|toml|xml|[^/]+\+xml|javascript|x-sh)$/.test(mime)
  )
    return "text";
  return null;
}

export function fileKind(name: string, mimetype = ""): FileKind | null {
  const mime = baseMime(mimetype);
  const extension = fileExtension(name);
  if (mime === "image/svg+xml" || (!mime && extension === "svg")) return "picture";
  if (mime === "application/pdf" || (!mime && extension === "pdf")) return "pdf";
  return filePreviewKind(name, mime) ?? mediaKind(name, mime);
}

export interface PreviewFile {
  name: string;
  href: string;
  mimetype?: string;
  size?: number;
  detail?: string;
  editing?: () => Promise<((text: string, etag: string) => Promise<string>) | null>;
}

interface PreviewOptions {
  originOf?: (index: number) => Element | null;
  onShow?: (index: number | null) => void;
}

function viewerOf(file: PreviewFile): "media" | "file" | null {
  const kind = fileKind(file.name, file.mimetype);
  if (kind === "image" || kind === "video") return "media";
  if (!kind || (file.href.startsWith("blob:") && kind !== "picture" && kind !== "audio")) return null;
  if (kind === "pdf" && (isTouch() || navigator.pdfViewerEnabled === false)) return null;
  return "file";
}

export function openFilePreviews(all: readonly PreviewFile[], start = 0, options: PreviewOptions = {}): boolean {
  const viewer = viewerOf(all[start]!);
  if (!viewer) return false;
  const peers = all.filter((file) => viewerOf(file) === viewer);
  const outer = (at: number): number => all.indexOf(peers[at]!);
  const shown = {
    originOf: (at: number) => options.originOf?.(outer(at)) ?? null,
    onShow: (at: number | null) => options.onShow?.(at === null ? null : outer(at)),
  };
  const first = peers.indexOf(all[start]!);
  const opened =
    viewer === "media"
      ? import("./media.ts").then(({ openMediaViewer }) =>
          openMediaViewer(
            peers.map((file) => ({
              kind: fileKind(file.name, file.mimetype) as "image" | "video",
              name: file.name,
              src: file.href,
              download: file.href,
              size: file.size,
            })),
            first,
            shown,
          ),
        )
      : import("./file-viewer.ts").then(({ openFileViewer }) => openFileViewer(peers, first, shown));
  void opened.catch((error: unknown) => {
    reportHandledError("web:file_preview", error);
    window.open(all[start]!.href, "_blank", "noopener,noreferrer");
  });
  return true;
}

export function openFilePreview(name: string, href: string, mimetype?: string, origin?: Element | null): boolean {
  return openFilePreviews([{ name, href, mimetype }], 0, { originOf: () => origin?.querySelector("img") ?? null });
}

export function previewFile(event: MouseEvent, name: string, href: string, mimetype?: string): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (openFilePreview(name, href, mimetype, event.currentTarget as Element | null)) event.preventDefault();
}
