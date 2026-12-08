import { swallow } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";
import type { FileItem } from "./file-list";
import { dropContents, folderDropMessage, folderToZipFile } from "./folder-drop";

export interface FileUpload {
  key: string;
  file: globalThis.File;
  scope: string | null;
  picture: string | null;
  state: "waiting" | "sending";
}

async function sha256Hex(data: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendFile(method: "POST" | "PUT", path: string, q: URLSearchParams, type: string, body: Blob) {
  q.set("sha", await sha256Hex(body));
  const r = await webFetch(withBase(`${path}?${q.toString()}`), {
    method,
    headers: { "content-type": type || "application/octet-stream" },
    body,
  });
  if (r.ok) return;
  const text = await r.text();
  let message = `Couldn't send this file (${r.status}).`;
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: string };
    message = parsed.message ?? parsed.error ?? message;
  } catch {
    if (text.trim()) message = text.trim();
  }
  throw new Error(message);
}

export function uploadFile(file: File, scope: string | null): Promise<void> {
  const q = new URLSearchParams({ name: file.name || "file" });
  if (scope) q.set("scope", scope);
  return sendFile("POST", "/api/files/upload", q, file.type, file);
}

export async function saveFileText(file: FileItem, text: string, previous: string): Promise<void> {
  const q = new URLSearchParams({ replaces: await sha256Hex(new Blob([previous])) });
  return sendFile("PUT", `/api/files/${encodeURIComponent(file.id)}/content`, q, file.mimetype, new Blob([text]));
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
