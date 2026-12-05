import { errMessage } from "../../chassis/src/errors";
import { webFetch, withBase } from "./core-bridge";
import { FolderDropError, folderToZipFile, isFolderReadError, splitDropItems } from "./folder-drop";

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

export function carriesFiles(data: DataTransfer | null): boolean {
  return Array.from(data?.types ?? []).includes("Files");
}

export async function droppedFiles(data: DataTransfer | null): Promise<{ files: File[]; trouble: string }> {
  const { files, folders } = splitDropItems(Array.from(data?.items ?? []));
  if (!files.length && !folders.length) files.push(...Array.from(data?.files ?? []));
  let trouble = "";
  for (const folder of folders) {
    try {
      files.push(await folderToZipFile(folder));
    } catch (err) {
      if (err instanceof FolderDropError) trouble = err.message;
      else if (isFolderReadError(err))
        trouble = "That drop included a folder this browser can't read. Zip it and drop the archive instead.";
      else trouble = errMessage(err, `Couldn't read "${folder.name}".`);
    }
  }
  return { files, trouble };
}
