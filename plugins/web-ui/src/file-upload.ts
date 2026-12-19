import { swallow } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { ApiError, fileContentUrl, webFetch, withBase } from "./core-fetch";
import type { FileItem } from "./file-list";
import { dropContents, folderDropMessage, folderToZipFile } from "./folder-drop";

export interface FileUpload {
  key: string;
  file: globalThis.File;
  scope: string | null;
  picture: string | null;
  state: "waiting" | "sending";
}

async function fileSha256(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function uploadFile(file: File, scope: string | null): Promise<void> {
  const q = new URLSearchParams();
  if (scope) q.set("scope", scope);
  q.set("name", file.name || "file");
  await sendFile("POST", withBase("/api/files/upload"), q, file);
}

export async function saveFileText(
  id: string,
  text: string,
  etag: string,
): Promise<{ file: FileItem | null; etag: string }> {
  const r = await sendFile(
    "PUT",
    fileContentUrl(id),
    new URLSearchParams(),
    new Blob([text]),
    { "if-match": etag },
    false,
  );
  const saved = r.headers.get("etag") ?? "";
  const file = await (r.json() as Promise<{ file?: FileItem }>).then(
    (body) => body?.file ?? null,
    (err: unknown) => (reportHandledError("web:file_save_reply", err), null),
  );
  const confirmed = saved || file?.etag || "";
  if (!confirmed) throw new ApiError("the save reply did not confirm the new version", r.status);
  return { file, etag: confirmed };
}

async function sendFile(
  method: string,
  url: string,
  q: URLSearchParams,
  file: Blob,
  headers: Record<string, string> = {},
  redirectOnUnauthorized = true,
): Promise<Response> {
  q.set("sha", await fileSha256(file));
  const r = await webFetch(`${url}?${q.toString()}`, {
    method,
    headers: { "content-type": file.type || "application/octet-stream", ...headers },
    body: file,
    redirectOnUnauthorized,
  });
  if (r.ok) return r;
  const text = await r.text().catch((cause: unknown) => {
    throw Object.assign(new ApiError(`HTTP ${r.status}`, r.status), { cause });
  });
  let message = `HTTP ${r.status}`;
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: string };
    message = parsed.message ?? parsed.error ?? message;
  } catch {
    if (text.trim()) message = text.trim();
  }
  throw new ApiError(message, r.status);
}

export function pickFiles(picked: (files: File[]) => void): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = () => picked(Array.from(input.files ?? []));
  input.click();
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
