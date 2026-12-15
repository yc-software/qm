import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { GrantedHandle, ScopeId } from "../types.ts";

const MAX_SHARED_ARTIFACT_BYTES = 10 * 1024 * 1024;

async function readGrantedArtifactBytes(
  files: FileArtifactStore | undefined,
  ownerScopeId: ScopeId,
  fileId: string,
): Promise<Buffer | null> {
  if (!files) return null;
  const opened = await files.open(fileId);
  if (!opened) return null;
  if (opened.artifact.ownerScopeId !== ownerScopeId) {
    opened.stream.destroy();
    return null;
  }
  if (opened.sizeBytes > MAX_SHARED_ARTIFACT_BYTES) {
    opened.stream.destroy();
    throw new Error(
      `shared file ${opened.artifact.name} is ${opened.sizeBytes} bytes — larger than the ${MAX_SHARED_ARTIFACT_BYTES}-byte shared-read limit`,
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of opened.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_SHARED_ARTIFACT_BYTES) {
      opened.stream.destroy();
      throw new Error(
        `shared file ${opened.artifact.name} exceeds the ${MAX_SHARED_ARTIFACT_BYTES}-byte shared-read limit`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export type SharedFileErrorCode = "shared_handle_ambiguous" | "shared_file_revoked";

export async function readContextFile(
  path: string,
  handles: readonly GrantedHandle[],
  files?: FileArtifactStore,
  onRead?: (grant: GrantedHandle) => void,
  filterReadable?: (candidates: readonly GrantedHandle[]) => Promise<GrantedHandle[]>,
  onRevoked?: (revoked: readonly GrantedHandle[]) => void,
): Promise<
  { grant: GrantedHandle; bytes: Uint8Array | null } | { error: string; errorCode: SharedFileErrorCode } | null
> {
  const matches = handles.filter((grant) => grant.handlePath === path);
  if (!matches.length) return null;
  const distinct = [...new Map(matches.map((grant) => [`${grant.ownerScopeId}\0${grant.fileId}`, grant])).values()];
  const active = filterReadable ? await filterReadable(distinct) : distinct;
  if (!active.length) {
    onRevoked?.(distinct);
    return {
      errorCode: "shared_file_revoked",
      error: `"${path}" is no longer shared with this conversation (access was removed during this turn); nothing was read. Ask the file's owner to share it again, or continue without it.`,
    };
  }
  if (active.length > 1) {
    const ids = active.map((grant) => `${grant.fileId} (${grant.ownerScopeId})`).join(", ");
    return {
      errorCode: "shared_handle_ambiguous",
      error: `ambiguous shared handle "${path}" maps to ${active.length} different files (${ids}); nothing was read. Fetch the specific file by ID via GET /v1/files/<id>/content or ask its owner to rename one.`,
    };
  }
  const grant = active[0]!;
  const bytes = await readGrantedArtifactBytes(files, grant.ownerScopeId, grant.fileId);
  if (bytes !== null) onRead?.(grant);
  return { grant, bytes };
}
