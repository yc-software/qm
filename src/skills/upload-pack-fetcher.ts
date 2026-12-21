import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { parseTar } from "../sandbox/tar.ts";
import { PACK_LIMITS, type SkillPackFetcher } from "./pack-fetcher.ts";
import type { SkillPack } from "./skill-pack-store.ts";
import { isProbablyBinary } from "./seed.ts";
import type { FetchedRepo, RepoFile } from "./ingest.ts";

const TAR_OVERHEAD_PER_FILE = 1024;

function packPath(name: string): string | null {
  const parts = name.replace(/^\.\//, "").split("/").filter(Boolean);
  if (!parts.length || name.startsWith("/")) return null;
  if (parts.some((part) => part === "." || part === ".." || part === "__MACOSX")) return null;
  const base = parts.at(-1)!;
  if (base.startsWith("._") || base === ".DS_Store") return null;
  return parts.join("/");
}

export function createUploadPackFetcher(opts: {
  open: (fileId: string) => Promise<{ sizeBytes: number; stream: Readable } | null>;
  maxFiles?: number;
  maxTotalBytes?: number;
}): SkillPackFetcher {
  const maxFiles = opts.maxFiles ?? PACK_LIMITS.maxFiles;
  const maxTotalBytes = opts.maxTotalBytes ?? PACK_LIMITS.maxTotalBytes;

  async function read(pack: SkillPack): Promise<Buffer> {
    const opened = await opts.open(pack.url);
    if (!opened) throw new Error(`skill pack ${pack.id} upload ${pack.url} is gone`);
    const cap = maxTotalBytes + maxFiles * TAR_OVERHEAD_PER_FILE;
    if (opened.sizeBytes > cap) {
      opened.stream.destroy();
      throw new Error(`pack exceeds max bytes (${maxTotalBytes})`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of opened.stream) {
      total += (chunk as Buffer).length;
      if (total > cap) {
        opened.stream.destroy();
        throw new Error(`pack exceeds max bytes (${maxTotalBytes})`);
      }
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  const version = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex").slice(0, 40);

  return {
    async resolveRef(pack) {
      return version(await read(pack));
    },
    async fetch(pack): Promise<FetchedRepo> {
      const bytes = await read(pack);
      const files: RepoFile[] = [];
      const seen = new Set<string>();
      let totalBytes = 0;
      for (const entry of await parseTar(bytes)) {
        const path = packPath(entry.path);
        if (!path || seen.has(path)) continue;
        if (files.length >= maxFiles) throw new Error(`pack exceeds max files (${maxFiles})`);
        totalBytes += entry.data.length;
        if (totalBytes > maxTotalBytes) throw new Error(`pack exceeds max bytes (${maxTotalBytes})`);
        seen.add(path);
        const binary = isProbablyBinary(entry.data);
        files.push({ path, text: binary ? "" : entry.data.toString("utf8"), binary });
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { commit: version(bytes), files };
    },
  };
}
