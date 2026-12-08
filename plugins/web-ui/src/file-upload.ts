import { errMessage, swallow } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";
import { createFileDragState } from "./file-drag";
import type { FileItem } from "./file-list";
import { carriesFiles, dropContents, folderDropMessage, folderToZipFile } from "./folder-drop";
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
const pendingViews = new Map<string | null, UploadView>();

export const uploadsInto = (scope: string | null): FileUpload[] => uploads.filter((upload) => upload.scope === scope);

export const uploadsSending = (): boolean => sending;

export function rejoinUploads(scope: string | null, view: UploadView): void {
  if (pendingViews.has(scope)) pendingViews.set(scope, view);
}

export function queueUploads(files: readonly File[], scope: string | null, view: UploadView): void {
  pendingViews.set(scope, view);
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
    pendingViews.get(next.scope)?.changed();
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
    const view = pendingViews.get(scope)!;
    const outcome = outcomes.get(view) ?? { added: [], troubles: [] };
    outcomes.set(view, outcome);
    if (file) outcome.added.push(file);
    else outcome.troubles.push(trouble!);
  }
  pendingViews.clear();
  for (const [view, { added, troubles }] of outcomes) await view.settled(added, troubles);
}

async function fileSha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadFile(file: File, scope: string | null): Promise<FileItem> {
  const q = new URLSearchParams();
  if (scope) q.set("scope", scope);
  q.set("sha", await fileSha256(file));
  q.set("name", file.name || "file");
  const r = await webFetch(withBase(`/api/files/upload?${q.toString()}`), {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  const text = await r.text();
  const failed = `Upload failed (${r.status})`;
  let parsed: { file?: FileItem; message?: string; error?: string };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch (cause) {
    throw new Error((!r.ok && text.trim()) || failed, { cause });
  }
  if (r.ok && parsed.file) return parsed.file;
  throw new Error(parsed.message ?? parsed.error ?? failed);
}

export function fileDropZone(
  zone: () => HTMLElement | null,
  landing: () => (files: File[], troubles: string[]) => void,
  onDragging?: (dragging: boolean) => void,
): { over: (e: DragEvent) => void; drop: (e: DragEvent) => void } {
  const drag = createFileDragState((dragging) => {
    zone()?.classList.toggle("dragging", dragging);
    onDragging?.(dragging);
  });
  return {
    over(e) {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.type === "dragenter") drag.enter(e);
    },
    drop(e) {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      drag.reset();
      const land = landing();
      void droppedFiles(e.dataTransfer).then(({ files, troubles }) => land(files, troubles));
    },
  };
}

async function droppedFiles(data: DataTransfer | null): Promise<{ files: File[]; troubles: string[] }> {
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
