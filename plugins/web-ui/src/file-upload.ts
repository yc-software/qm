import { errMessage, swallow } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";
import type { FileItem } from "./file-list";
import { dropContents, folderDropMessage, folderToZipFile } from "./folder-drop";
import { browserRenderableImage } from "./media-layout";

export interface FileUpload {
  key: string;
  file: globalThis.File;
  scope: string | null;
  picture: string | null;
  state: "waiting" | "sending";
}

export interface UploadView {
  changed: () => void;
  settled: (added: FileItem[], troubles: string[]) => void | Promise<void>;
}

let uploads: FileUpload[] = [];
let sending = false;
const views = new Map<string | null, UploadView>();

export const uploadsInto = (scope: string | null): FileUpload[] => uploads.filter((upload) => upload.scope === scope);

export const uploadsSending = (): boolean => sending;

export function watchUploads(scope: string | null, view: UploadView): void {
  views.set(scope, view);
}

export function queueUploads(files: readonly File[], scope: string | null, view: UploadView): void {
  watchUploads(scope, view);
  uploads = [
    ...uploads,
    ...files.map((file): FileUpload => ({
      key: crypto.randomUUID(),
      file,
      scope,
      picture: browserRenderableImage(file.type) ? URL.createObjectURL(file) : null,
      state: "waiting",
    })),
  ];
  view.changed();
  void sendQueued();
}

async function sendQueued(): Promise<void> {
  if (sending) return;
  sending = true;
  const sent: Array<{ scope: string | null; file?: FileItem; trouble?: string }> = [];
  for (let next = uploads.find((u) => u.state === "waiting"); next; next = uploads.find((u) => u.state === "waiting")) {
    next.state = "sending";
    views.get(next.scope)?.changed();
    try {
      sent.push({ scope: next.scope, file: await uploadFile(next.file, next.scope) });
    } catch (e) {
      swallow("web:file_upload", e);
      sent.push({ scope: next.scope, trouble: `Couldn't add "${next.file.name}": ${errMessage(e, "Upload failed.")}` });
    }
    const done = next;
    uploads = uploads.filter((u) => u !== done);
    if (done.picture) URL.revokeObjectURL(done.picture);
  }
  sending = false;
  const outcomes = new Map<UploadView, { added: FileItem[]; troubles: string[] }>();
  for (const { scope, file, trouble } of sent) {
    const view = views.get(scope)!;
    const outcome = outcomes.get(view) ?? { added: [], troubles: [] };
    outcomes.set(view, outcome);
    if (trouble) outcome.troubles.push(trouble);
    else outcome.added.push(file!);
  }
  for (const [view, { added, troubles }] of outcomes) await view.settled(added, troubles);
}

async function sha256Hex(data: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendFile(
  method: "POST" | "PUT",
  path: string,
  q: URLSearchParams,
  body: Blob,
  headers: Record<string, string>,
): Promise<{ file: FileItem; etag: string }> {
  q.set("sha", await sha256Hex(body));
  const r = await webFetch(withBase(`${path}?${q.toString()}`), { method, headers, body });
  const text = await r.text();
  let parsed: { file?: FileItem; message?: string; error?: string } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = { message: text.trim() };
  }
  if (r.ok) return { file: parsed.file!, etag: r.headers.get("etag") ?? "" };
  throw new Error(parsed.message || parsed.error || `Couldn't send this file (${r.status}).`);
}

async function uploadFile(file: File, scope: string | null): Promise<FileItem> {
  const q = new URLSearchParams({ name: file.name || "file" });
  if (scope) q.set("scope", scope);
  const type = file.type || "application/octet-stream";
  return (await sendFile("POST", "/api/files/upload", q, file, { "content-type": type })).file;
}

export function saveFileText(file: FileItem, text: string, etag: string): Promise<{ file: FileItem; etag: string }> {
  return sendFile("PUT", `/api/files/${encodeURIComponent(file.id)}/content`, new URLSearchParams(), new Blob([text]), {
    "content-type": file.mimetype,
    "if-match": etag,
  });
}

export async function droppedFiles(data: DataTransfer | null): Promise<{ files: File[]; troubles: string[] }> {
  const { files, folders } = dropContents(data);
  const troubles: string[] = [];
  for (const folder of folders) {
    try {
      files.push(await folderToZipFile(folder));
    } catch (err) {
      swallow("web:folder_drop", err);
      troubles.push(folderDropMessage(err, `Couldn't read "${folder.name}".`));
    }
  }
  return { files, troubles };
}
