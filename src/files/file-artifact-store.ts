import { createHash } from "node:crypto";
import { MIMEType } from "node:util";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { ScopeId } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";
import type { ByteRange, ByteSource } from "./durable-byte-store.ts";
import { swallow } from "../util/errors.ts";

export function fileMimeType(mimetype: string): MIMEType {
  try {
    return new MIMEType(mimetype);
  } catch {
    return new MIMEType("application/octet-stream");
  }
}

export type FileDirection = "in" | "out";
export type FileSource = "live" | "backfill";

export interface FileArtifact {
  id: string;
  ownerScopeId: ScopeId;
  createdBy: string;
  name: string;
  path: string;
  mimetype: string;
  sizeBytes: number;
  blobKey: string | null;
  sha256: string | null;
  direction: FileDirection;
  source: FileSource;
  createdInScope?: ScopeId;
  createdAt: number;
  updatedAt: number;
  enabled: boolean;
}

export const fileEtag = (file: Pick<FileArtifact, "blobKey">): string => `"${file.blobKey}"`;

type EditPrecondition = { kind: "any" } | { kind: "tags"; blobKeys: readonly string[] };

type ParsedIfMatch =
  EditPrecondition | { kind: "missing" } | { kind: "empty" } | { kind: "weak_only" } | { kind: "invalid" };

type ReplaceContentResult<R extends string = never> =
  | { status: "ok"; artifact: FileArtifact }
  | { status: "stale" }
  | { status: "expired" }
  | { status: "aborted"; reason: R };

export function parseIfMatch(header: string | undefined): ParsedIfMatch {
  if (header === undefined) return { kind: "missing" };
  const trimmed = header.trim();
  if (trimmed === "*") return { kind: "any" };
  const items: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === "," && !inQuotes) {
      items.push(header.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (inQuotes) return { kind: "invalid" };
  items.push(header.slice(start).trim());
  const nonEmpty = items.filter((item) => item.length > 0);
  if (nonEmpty.length === 0) return { kind: "empty" };
  const blobKeys: string[] = [];
  let sawWeak = false;
  for (const item of nonEmpty) {
    if (item.startsWith('W/"') && item.endsWith('"') && item.length >= 4 && !item.slice(3, -1).includes('"')) {
      sawWeak = true;
    } else if (item.startsWith('"') && item.endsWith('"') && item.length >= 2 && !item.slice(1, -1).includes('"')) {
      blobKeys.push(item.slice(1, -1));
    } else {
      return { kind: "invalid" };
    }
  }
  if (blobKeys.length === 0 && sawWeak) return { kind: "weak_only" };
  return { kind: "tags", blobKeys };
}

export function matchesEditPrecondition(blobKey: string, precondition: EditPrecondition): boolean {
  return precondition.kind === "any" || precondition.blobKeys.includes(blobKey);
}

export interface PutFileInput {
  id: string;
  ownerScopeId: ScopeId;
  createdBy: string;
  name: string;
  path: string;
  mimetype: string;
  data: ByteSource;
  direction: FileDirection;
  createdInScope?: ScopeId;
  createdAt?: number;
  maxBytes?: number;
  reuseExistingPath?: boolean;
}

type PublishFileInput = Omit<PutFileInput, "data" | "maxBytes"> & {
  blobKey: string;
  sizeBytes: number;
  sha256: string | null;
};

export interface FilePage {
  files: FileArtifact[];
  nextCursor?: string;
}

export interface ListOwnedOptions {
  limit?: number;
  cursor?: string;
  includeDisabled?: boolean;
  createdInScope?: ScopeId;
  ownerScope?: ScopeId;
  nameQuery?: string;
  name?: string;
}

export type FileArtifactRef = Pick<FileArtifact, "ownerScopeId" | "id">;
export class FileArtifactDeletedError extends Error {
  constructor() {
    super("file was deleted");
    this.name = "FileArtifactDeletedError";
  }
}

export interface FileArtifactStore {
  put(input: PutFileInput): Promise<{ artifact: FileArtifact; created: boolean }>;
  publish(input: PublishFileInput): Promise<{ artifact: FileArtifact; created: boolean }>;

  get(id: string, opts?: { includeDisabled?: boolean }): Promise<FileArtifact | null>;

  getMany?(ids: readonly string[]): Promise<FileArtifact[]>;

  open(id: string, range?: ByteRange): Promise<{ artifact: FileArtifact; sizeBytes: number; stream: Readable } | null>;

  openArtifact?(
    artifact: FileArtifact,
    range?: ByteRange,
  ): Promise<{ artifact: FileArtifact; sizeBytes: number; stream: Readable } | null>;

  listOwnedByScopes(scopes: readonly ScopeId[], opts?: ListOwnedOptions): Promise<FilePage>;

  listDocuments(
    scopes: readonly ScopeId[],
    sharedRefs: readonly FileArtifactRef[],
    opts?: ListOwnedOptions,
  ): Promise<FilePage>;

  resolveByIds(refs: readonly FileArtifactRef[]): Promise<FileArtifact[]>;

  setEnabled(id: string, enabled: boolean): Promise<void>;

  setOwnerScope(tenant: Tenant, id: string, ownerScopeId: ScopeId): Promise<void>;

  replaceContent<R extends string = never>(
    tenant: Tenant,
    held: FileArtifact,
    precondition: EditPrecondition,
    data: ByteSource,
    maxBytes: number,
    editedBy: string,
    impersonatedBy?: string,
    beforeCommit?: () => Promise<R | null>,
  ): Promise<ReplaceContentResult<R>>;

  reclaimBlobs?(): Promise<number>;

  delete(id: string): Promise<void>;
}

export async function loadAuthorizedArtifacts(
  files: Pick<FileArtifactStore, "get" | "getMany">,
  ids: readonly string[],
  authorize: (artifact: FileArtifact) => boolean | Promise<boolean>,
): Promise<{ artifacts: Map<string, FileArtifact>; failed: Set<string> }> {
  const unique = [...new Set(ids)];
  const failed = new Set<string>();
  if (!unique.length) return { artifacts: new Map(), failed };
  const loaded: FileArtifact[] = [];
  if (files.getMany) {
    try {
      loaded.push(...(await files.getMany(unique)));
    } catch (e) {
      swallow("files: load artifacts", e);
      for (const id of unique) failed.add(id);
    }
  } else {
    const settled = await Promise.allSettled(unique.map((id) => files.get(id)));
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") {
        if (r.value) loaded.push(r.value);
        return;
      }
      swallow(`files: load artifact ${unique[i]}`, r.reason);
      failed.add(unique[i]!);
    });
  }
  const { readable, failed: authFailed } = await authorizeArtifacts(loaded, authorize);
  for (const id of authFailed) failed.add(id);
  return { artifacts: new Map(readable.map((artifact) => [artifact.id, artifact])), failed };
}

export async function recheckAuthorizedArtifacts(
  files: Pick<FileArtifactStore, "get" | "getMany">,
  loaded: readonly FileArtifact[],
  authorize: (artifact: FileArtifact) => boolean | Promise<boolean>,
): Promise<Set<string>> {
  const { artifacts } = await loadAuthorizedArtifacts(
    files,
    loaded.map((artifact) => artifact.id),
    authorize,
  );
  const unchanged = loaded.filter((artifact) => {
    const current = artifacts.get(artifact.id);
    return current?.ownerScopeId === artifact.ownerScopeId && current.blobKey === artifact.blobKey;
  });
  return new Set(unchanged.map((artifact) => artifact.id));
}

async function authorizeArtifacts(
  artifacts: readonly FileArtifact[],
  authorize: (artifact: FileArtifact) => boolean | Promise<boolean>,
): Promise<{ readable: FileArtifact[]; failed: Set<string> }> {
  const settled = await Promise.allSettled(artifacts.map(async (artifact) => authorize(artifact)));
  const readable: FileArtifact[] = [];
  const failed = new Set<string>();
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      if (r.value) readable.push(artifacts[i]!);
      return;
    }
    swallow(`files: authorize artifact ${artifacts[i]!.id}`, r.reason);
    failed.add(artifacts[i]!.id);
  });
  return { readable, failed };
}

export async function openAuthorizedArtifact(
  files: Pick<FileArtifactStore, "open" | "openArtifact">,
  artifact: FileArtifact,
  range?: ByteRange,
): Promise<{ artifact: FileArtifact; sizeBytes: number; stream: Readable } | null> {
  const opened = files.openArtifact ? await files.openArtifact(artifact, range) : await files.open(artifact.id, range);
  if (!opened) return null;
  if (opened.artifact.ownerScopeId !== artifact.ownerScopeId || opened.artifact.blobKey !== artifact.blobKey) {
    opened.stream.destroy();
    return null;
  }
  return opened;
}

export function fileArtifactId(seed: string, direction: FileDirection, batchIndex: number): string {
  return createHash("sha256").update(`${seed}:${direction}:${batchIndex}`).digest("hex").slice(0, 32);
}

export async function latestOwnedFile(
  files: Pick<FileArtifactStore, "listOwnedByScopes" | "open">,
  owner: ScopeId,
  name: string,
): Promise<{ artifact: FileArtifact; text: string } | undefined> {
  const [artifact] = (await files.listOwnedByScopes([owner], { name, limit: 1 })).files;
  const opened = artifact ? await files.open(artifact.id) : null;
  return opened ? { artifact: opened.artifact, text: (await text(opened.stream)).trim() } : undefined;
}

export function artifactPath(id: string, name: string): string {
  return `artifacts/${id}/${name}`;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export function encodeCursor(a: FileArtifact): string {
  return Buffer.from(`${a.createdAt}|${a.id}`, "utf8").toString("base64url");
}
export function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  try {
    const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (at == null || id == null) return null;
    const createdAt = Number(at);
    return Number.isFinite(createdAt) ? { createdAt, id } : null;
  } catch {
    return null;
  }
}

export function clampFilePageLimit(limit?: number): number {
  if (limit == null || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), MAX_LIMIT);
}
