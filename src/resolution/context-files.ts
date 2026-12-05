import type { Readable } from "node:stream";
import { fileContentRequest } from "../core/documents.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { GrantedHandle } from "../types.ts";

const MAX_READ_BYTES = 10 * 1024 * 1024;

export async function storedFileBytes(
  id: string,
  file: { name: string; sizeBytes: number; stream: Readable },
): Promise<Buffer> {
  const tooLarge = (sizeBytes: number) =>
    new Error(
      `${file.name} is ${sizeBytes} bytes, over the ${MAX_READ_BYTES}-byte read limit; download it onto a computer with ${fileContentRequest(id)}`,
    );
  if (file.sizeBytes > MAX_READ_BYTES) {
    file.stream.destroy();
    throw tooLarge(file.sizeBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of file.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_READ_BYTES) {
      file.stream.destroy();
      throw tooLarge(total);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readContextFile(
  id: string,
  handles: readonly GrantedHandle[],
  files?: FileArtifactStore,
  onRead?: (grant: GrantedHandle) => void,
): Promise<{ grant: GrantedHandle; name: string; bytes: Uint8Array | null } | null> {
  const grant = handles.find((candidate) => candidate.fileId === id);
  if (!grant) return null;
  const opened = await files?.open(id);
  if (!opened || opened.artifact.ownerScopeId !== grant.ownerScopeId) {
    opened?.stream.destroy();
    return { grant, name: id, bytes: null };
  }
  const { name } = opened.artifact;
  const bytes = await storedFileBytes(id, { name, sizeBytes: opened.sizeBytes, stream: opened.stream });
  onRead?.(grant);
  return { grant, name, bytes };
}
