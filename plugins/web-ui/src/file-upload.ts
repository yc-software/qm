import { swallow } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";
import { dropContents, folderDropMessage, folderToZipFile } from "./folder-drop";

export interface FileUpload {
  key: string;
  file: globalThis.File;
  scope: string | null;
  picture: string | null;
  state: "waiting" | "sending" | "failed";
}

async function fileSha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function uploadFile(file: File, scope: string | null): Promise<void> {
  const q = new URLSearchParams();
  if (scope) q.set("scope", scope);
  q.set("sha", await fileSha256(file));
  q.set("name", file.name || "file");
  const r = await webFetch(withBase(`/api/files/upload?${q.toString()}`), {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  if (r.ok) return;
  const text = await r.text();
  let message = `Upload failed (${r.status})`;
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: string };
    message = parsed.message ?? parsed.error ?? message;
  } catch {
    if (text.trim()) message = text.trim();
  }
  throw new Error(message);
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
