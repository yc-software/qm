import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { AuditLog } from "../audit/audit-log.ts";
import { MAX_ATTACHMENT_BYTES, mimeFromName, safeAttachmentName } from "../core/attachments.ts";
import { fileContentRequest } from "../core/documents.ts";
import { readContextFile, storedFileBytes, type SharedFileErrorCode } from "../resolution/context-files.ts";
import { isOwnScopeBotWork } from "../resolution/context-filter.ts";
import type { TurnContext } from "../resolution/turn-context.ts";
import type { Tenant } from "../tenants/context.ts";
import type { GrantedHandle, ScopeId } from "../types.ts";
import { withAbort } from "../util/async.ts";
import { fileWebUrl } from "../util/conversation-links.ts";
import { tryDecodeUtf8 } from "../util/text.ts";
import { artifactPath, fileArtifactId, type FileArtifact, type FileArtifactStore } from "./file-artifact-store.ts";

export interface AgentFileRead {
  content: string | null;
  sourceScopeId: ScopeId | null;
  shared?: true;
  error?: string;
  errorCode?: SharedFileErrorCode;
}

export interface SavedFile {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
  url?: string;
}

export interface ListedFiles {
  files: Array<Omit<SavedFile, "url"> & { shared: boolean }>;
  nextCursor?: string;
}

export interface AgentFilesDeps {
  tenant: Tenant;
  files?: FileArtifactStore;
  home?: ScopeId | null;
  createdBy: string;
  botActor?: boolean;
  grantedHandles: readonly GrantedHandle[];
  context?: Pick<TurnContext, "readFile" | "liveFiles">;
  openStoredFile?: (id: string) => Promise<(FileArtifact & { stream: Readable }) | null>;
  auditLog?: AuditLog;
  publicWebUrl?: string;
}

export function createAgentFiles(deps: AgentFilesDeps) {
  const home = deps.home ?? null;
  const library =
    home && !isOwnScopeBotWork({ actorId: deps.createdBy, scopeId: home, botActor: deps.botActor }) ? home : null;

  const openOwnFile = async (id: string) => {
    const opened = library ? await deps.files?.open(id) : null;
    if (opened && opened.artifact.ownerScopeId === library)
      return { ...opened.artifact, sizeBytes: opened.sizeBytes, stream: opened.stream };
    opened?.stream.destroy();
    return (await deps.openStoredFile?.(id)) ?? null;
  };

  return {
    async read(id: string, signal?: AbortSignal): Promise<AgentFileRead> {
      signal?.throwIfAborted();
      const shared = await withAbort(
        () => deps.context?.readFile(id) ?? readContextFile(id, deps.grantedHandles, deps.files),
        signal,
      );
      if (shared && "error" in shared)
        return { content: null, sourceScopeId: null, error: shared.error, errorCode: shared.errorCode };
      const own = shared ? null : await withAbort(() => openOwnFile(id), signal);
      const file = shared
        ? { name: shared.name, ownerScopeId: shared.grant.ownerScopeId, bytes: shared.bytes }
        : own && {
            name: own.name,
            ownerScopeId: own.ownerScopeId,
            bytes: await withAbort(() => storedFileBytes(id, own), signal),
          };
      if (!file?.bytes) return { content: null, sourceScopeId: file?.ownerScopeId ?? null };
      return {
        content:
          tryDecodeUtf8(file.bytes) ??
          `[binary file ${file.name}, Files ID ${id}; send it by ID or download it onto a computer with ${fileContentRequest(id)}]`,
        sourceScopeId: file.ownerScopeId,
        ...(shared || file.ownerScopeId !== home ? { shared: true } : {}),
      };
    },

    async list(opts?: { query?: string; cursor?: string }): Promise<ListedFiles> {
      if (!deps.files) throw new Error("Files are not available in this conversation");
      const handles = deps.context ? await deps.context.liveFiles() : deps.grantedHandles;
      const page = await deps.files.listDocuments(
        library ? [library] : [],
        handles.map(({ ownerScopeId, fileId }) => ({ ownerScopeId, id: fileId })),
        { ...(opts?.query ? { nameQuery: opts.query } : {}), ...(opts?.cursor ? { cursor: opts.cursor } : {}) },
      );
      return {
        files: page.files.map(({ id, name, mimetype, sizeBytes, ownerScopeId }) => ({
          id,
          name,
          mimetype,
          sizeBytes,
          shared: ownerScopeId !== home,
        })),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },

    async save(input: { name: string; data: Uint8Array; fromComputer: boolean }): Promise<SavedFile> {
      if (!deps.files || !home) throw new Error("this conversation cannot save to Files");
      if (input.data.length > MAX_ATTACHMENT_BYTES) throw tooLargeToSave(input.name, input.data.length);
      const name = safeAttachmentName(input.name);
      const guessed = mimeFromName(name);
      const id = fileArtifactId(`save:${home}:${randomUUID()}`, "out", 0);
      const { artifact } = await deps.files.put({
        id,
        ownerScopeId: home,
        createdBy: deps.createdBy,
        name,
        path: artifactPath(id, name),
        mimetype: !input.fromComputer && guessed === "application/octet-stream" ? "text/plain" : guessed,
        data: input.data,
        direction: "out",
        createdInScope: home,
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      deps.auditLog?.record(deps.tenant, {
        at: Date.now(),
        principalId: deps.createdBy,
        action: "file.upload",
        resource: artifact.path,
        scopeLabel: home,
      });
      const url = fileWebUrl(deps.publicWebUrl, id);
      return { id, name, mimetype: artifact.mimetype, sizeBytes: artifact.sizeBytes, ...(url ? { url } : {}) };
    },
  };
}

export function tooLargeToSave(name: string, sizeBytes: number): Error {
  return new Error(
    `${name} is ${sizeBytes} bytes, over the ${MAX_ATTACHMENT_BYTES}-byte limit for files write; upload it with the helper in GET /v1/apis?q=files`,
  );
}
