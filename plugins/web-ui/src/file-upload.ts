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

export async function uploadFile(file: File, scope: string | null): Promise<FileItem> {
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
