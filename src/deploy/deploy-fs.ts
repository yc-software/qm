import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { safeRelativePath, trimTrailing, trimTrailingSlashes } from "../util/text.ts";

export function bytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? Buffer.from(data, "utf8") : data;
}

export function gitBlobSha(data: Uint8Array): string {
  return createHash("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
}

function isGitMetadataComponent(part: string): boolean {
  const p = trimTrailing(part.normalize("NFC"), (char) => /[.\s]/.test(char)).toLowerCase();
  return p === ".git" || /^git~[0-9]+$/.test(p);
}

export function carriesGitMetadata(path: string): boolean {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).some(isGitMetadataComponent);
}

export function normalizeRelPath(path: string): string {
  return safeRelativePath(path, "app path", isGitMetadataComponent);
}

export function posixJoin(base: string, rel: string): string {
  return `${trimTrailingSlashes(base)}/${rel.replace(/^\/+/, "")}`;
}

export async function readTree(
  root: string,
  opts: { tolerateMissing?: boolean } = {},
): Promise<Array<{ path: string; data: Uint8Array }>> {
  let entries;
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch (e) {
    if (opts.tolerateMissing && (e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: Array<{ path: string; data: Uint8Array }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out.push({ path: relative(root, full).split(sep).join("/"), data: await readFile(full) });
  }
  return out;
}
