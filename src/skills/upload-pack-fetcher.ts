import type { Readable } from "node:stream";
import type { FileArtifact } from "../files/file-artifact-store.ts";
import { parseTar } from "../sandbox/tar.ts";
import { PACK_LIMITS, type SkillPackFetcher } from "./pack-fetcher.ts";
import type { SkillPack } from "./skill-pack-store.ts";
import { safeSkillFilePath } from "./skill-store.ts";
import { isProbablyBinary } from "./seed.ts";
import type { FetchedRepo, RepoFile } from "./ingest.ts";

const TAR_BYTES_CAP = PACK_LIMITS.maxTotalBytes + PACK_LIMITS.maxFiles * 1024;

function packPath(name: string): string | null {
  let path: string;
  try {
    path = safeSkillFilePath(name);
  } catch {
    return null;
  }
  const parts = path.split("/");
  const base = parts.at(-1)!;
  if (parts.includes("__MACOSX") || base.startsWith("._") || base === ".DS_Store") return null;
  return path;
}

const version = (artifact: Pick<FileArtifact, "id" | "sha256" | "blobKey">): string =>
  artifact.sha256 ?? artifact.blobKey ?? artifact.id;

export function createUploadPackFetcher(opts: {
  get: (fileId: string) => Promise<FileArtifact | null>;
  open: (fileId: string) => Promise<{ artifact: FileArtifact; sizeBytes: number; stream: Readable } | null>;
}): SkillPackFetcher {
  return {
    async resolveRef(pack: SkillPack) {
      const artifact = await opts.get(pack.url);
      if (!artifact) throw new Error(`skill pack ${pack.id} upload ${pack.url} is gone`);
      return version(artifact);
    },
    async fetch(pack): Promise<FetchedRepo> {
      const opened = await opts.open(pack.url);
      if (!opened) throw new Error(`skill pack ${pack.id} upload ${pack.url} is gone`);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of opened.stream) {
        total += (chunk as Buffer).length;
        if (total > TAR_BYTES_CAP) {
          opened.stream.destroy();
          throw new Error(`pack exceeds max bytes (${PACK_LIMITS.maxTotalBytes})`);
        }
        chunks.push(chunk as Buffer);
      }
      const files: RepoFile[] = [];
      const seen = new Set<string>();
      let totalBytes = 0;
      for (const entry of await parseTar(Buffer.concat(chunks))) {
        const path = packPath(entry.path);
        if (!path || seen.has(path)) continue;
        if (files.length >= PACK_LIMITS.maxFiles) throw new Error(`pack exceeds max files (${PACK_LIMITS.maxFiles})`);
        totalBytes += entry.data.length;
        if (totalBytes > PACK_LIMITS.maxTotalBytes)
          throw new Error(`pack exceeds max bytes (${PACK_LIMITS.maxTotalBytes})`);
        seen.add(path);
        const binary = isProbablyBinary(entry.data);
        files.push({ path, text: binary ? "" : entry.data.toString("utf8"), binary });
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { commit: version(opened.artifact), files };
    },
  };
}
