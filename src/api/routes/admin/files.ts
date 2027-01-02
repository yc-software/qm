import { parseScopeId } from "../../../types.ts";
import { ByteSourceTooLargeError } from "../../../files/durable-byte-store.ts";
import { fileArtifactId, openAuthorizedArtifact, type FileArtifact } from "../../../files/file-artifact-store.ts";
import { MAX_ATTACHMENT_BYTES, mimeFromName, safeAttachmentName } from "../../../core/attachments.ts";
import { contentDispositionAttachment, contentTypeWithUtf8Charset, sendJson } from "../../http.ts";
import { relayStream } from "../../../../plugins/chassis/src/http.ts";
import { audit, authorizeAdmin, orgScope, requireOrgAdmin, requireScopedAdmin } from "../shared.ts";
import { browserUploadFields, stageBrowserUpload } from "../blobs.ts";
import { usesBrowserSession } from "../route.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { discoverScopes, FILES_PAGE_SIZE } from "./common.ts";
import { archivesOff } from "../harness-sessions.ts";

const FILE_PREVIEW_MAX_BYTES = 256 * 1024;
const FILES_LIST_MAX = 2000;
const SESSION_ARCHIVES_PAGE_MAX = 500;
const INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "application/pdf",
  "text/plain",
]);

function fileView(a: FileArtifact) {
  return {
    id: a.id,
    scopeId: a.ownerScopeId,
    name: a.name,
    path: a.path,
    mimetype: a.mimetype,
    size: a.sizeBytes,
    direction: a.direction,
    createdAt: a.createdAt,
    openable: a.blobKey != null,
  };
}

export async function readAdminFile(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const id = url.searchParams.get("id") ?? "";
  if (!id) return sendJson(res, 400, { error: "bad_request", message: "id required" });
  const art = await deps.files.get(id);
  if (!art) return sendJson(res, 404, { error: "not_found" });
  const actor = await authorizeAdmin(ctx, art.ownerScopeId);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "file.read", resource: art.path, scopeLabel: art.ownerScopeId });
  const opened = await openAuthorizedArtifact(deps.files, art);
  if (!opened) return sendJson(res, 404, { error: "not_found" });
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of opened.stream) {
    const b = chunk as Buffer;
    if (total + b.length >= FILE_PREVIEW_MAX_BYTES) {
      chunks.push(b.subarray(0, FILE_PREVIEW_MAX_BYTES - total));
      truncated = true;
      opened.stream.destroy();
      break;
    }
    chunks.push(b);
    total += b.length;
  }
  const content = Buffer.concat(chunks).toString("utf8");
  return sendJson(res, 200, {
    id: art.id,
    scopeId: art.ownerScopeId,
    path: art.path,
    name: art.name,
    mimetype: art.mimetype,
    content,
    truncated,
  });
}

export async function downloadAdminFile(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const id = url.searchParams.get("id") ?? "";
  if (!id) return sendJson(res, 400, { error: "bad_request", message: "id required" });
  const art = await deps.files.get(id);
  if (!art) return sendJson(res, 404, { error: "not_found" });
  const actor = await authorizeAdmin(ctx, art.ownerScopeId);
  if (!actor) return;
  const mime = art.mimetype.split(";")[0]!.trim().toLowerCase();
  const inline = INLINE_MIMES.has(mime);
  audit(ctx, {
    principalId: actor.id,
    action: inline ? "file.view" : "file.download",
    resource: art.path,
    scopeLabel: art.ownerScopeId,
  });
  const opened = await openAuthorizedArtifact(deps.files, art);
  if (!opened) return sendJson(res, 404, { error: "not_found" });
  res.writeHead(200, {
    "content-type": inline ? contentTypeWithUtf8Charset(art.mimetype) : "application/octet-stream",
    "content-length": String(opened.sizeBytes),
    "content-disposition": contentDispositionAttachment(art.name, inline ? "inline" : "attachment"),
    "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff",
    ...(inline ? { "content-security-policy": "sandbox" } : {}),
  });
  relayStream(opened.stream, res);
  return;
}

export async function listAdminFiles(ctx: ApiCtx): Promise<void> {
  const { res, app, deps, url } = ctx;
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  const nameQuery = (url.searchParams.get("q") ?? "").trim();
  audit(ctx, { principalId: actor.id, action: "files.read", resource: "files", scopeLabel: scope });
  const orgWide = parseScopeId(scope).kind === "org";
  const scopes = orgWide ? [...(await discoverScopes(app, deps, tenantOf(ctx))).keys()] : [scope];
  const files: ReturnType<typeof fileView>[] = [];
  let cursor: string | undefined;
  do {
    const page = await deps.files.listOwnedByScopes(scopes, {
      limit: FILES_PAGE_SIZE,
      ...(nameQuery ? { nameQuery } : {}),
      ...(cursor ? { cursor } : {}),
    });
    files.push(...page.files.map(fileView));
    cursor = page.nextCursor;
  } while (cursor && files.length < FILES_LIST_MAX);
  return sendJson(res, 200, { scopeId: scope, files });
}

export async function listSessionArchives(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const actor = await requireOrgAdmin(ctx);
  if (!actor) return;
  if (!deps.sessionArchives) return archivesOff(ctx);
  const rawSince = url.searchParams.get("since") ?? "";
  const since = /^\d+$/.test(rawSince) ? Number(rawSince) : Date.parse(rawSince);
  if (!Number.isFinite(since))
    return sendJson(res, 400, { error: "bad_request", message: "since must be an ISO time or epoch milliseconds" });
  const limit = Math.min(
    SESSION_ARCHIVES_PAGE_MAX,
    Math.max(1, Math.floor(Number(url.searchParams.get("limit"))) || SESSION_ARCHIVES_PAGE_MAX),
  );
  const cursor = url.searchParams.get("cursor") || undefined;
  audit(ctx, {
    principalId: actor.id,
    action: "session-archives.read",
    resource: "session-archives",
    scopeLabel: orgScope(deps),
  });
  return sendJson(res, 200, await deps.sessionArchives.listSince(since, { limit, ...(cursor ? { cursor } : {}) }));
}

export async function uploadAdminFile(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  const streamed = usesBrowserSession(ctx.req, { browser: "self" });
  const staged = streamed ? await stageBrowserUpload(ctx) : null;
  if (streamed && !staged) return;
  const b = (staged ? { blobId: staged.blobId, ...browserUploadFields(ctx) } : body) as {
    blobId?: unknown;
    name?: unknown;
    mimetype?: unknown;
  };
  const blobId = typeof b.blobId === "string" ? b.blobId.trim() : "";
  const name = safeAttachmentName(typeof b.name === "string" ? b.name : "");
  const mimetype =
    (typeof b.mimetype === "string" && b.mimetype ? b.mimetype : mimeFromName(name))
      .split(";")[0]!
      .trim()
      .toLowerCase() || mimeFromName(name);
  if (!blobId) return sendJson(res, 400, { error: "bad_request", message: "blobId required" });
  const opened = await deps.blobTransfer.open(blobId);
  if (!opened) return sendJson(res, 404, { error: "not_found", message: "staged blob not found" });
  const id = fileArtifactId(`admin-upload:${actor.id}:${scope}:${Date.now()}:${blobId}`, "in", 0);
  const path = `artifacts/${id}/${name}`;
  try {
    const { artifact } = await deps.files.put({
      id,
      ownerScopeId: scope,
      createdBy: actor.id,
      name,
      path,
      mimetype,
      data: opened.stream,
      direction: "in",
      createdInScope: scope,
      maxBytes: MAX_ATTACHMENT_BYTES,
    });
    audit(ctx, { principalId: actor.id, action: "file.upload", resource: path, scopeLabel: scope });
    return sendJson(res, 200, { file: fileView(artifact) });
  } catch (e) {
    if (e instanceof ByteSourceTooLargeError)
      return sendJson(res, 413, { error: "payload_too_large", message: e.message });
    throw e;
  } finally {
    await deps.blobTransfer.delete(blobId);
  }
}
