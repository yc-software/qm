import { finished, PassThrough, type Readable } from "node:stream";
import { verifyBlobTransferCapability } from "../../auth/capability-token.ts";
import { verifySurfaceAccessOrReject } from "./context.ts";
import { ByteSourceTooLargeError } from "../../files/durable-byte-store.ts";
import type { ScopeId } from "../../types.ts";
import {
  type BlobInfo,
  BlobHashMismatchError,
  BlobTooLargeError,
  MAX_BLOB_BYTES,
  MAX_STAGE_BLOB_BYTES,
} from "../../persistence/blob-transfer.ts";
import { CAPABILITY_HEADER } from "../contract.ts";
import { tenantOf, usesBrowserSession } from "./route.ts";
import { withCleanup } from "../../util/errors.ts";
import { canonicalPayload } from "../../../plugins/chassis/src/source-auth-sign.ts";
import { extendBodyDeadline, headerValue, sendJson, verifyOrReject } from "../http.ts";
import { relayStream } from "../../../plugins/chassis/src/http.ts";

const STAGE_UPLOAD_DEADLINE_MS = 1_800_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
import type { ApiCtx, BaseCtx, Route } from "./route.ts";

type BlobDir = "read" | "write";

type BlobAuthz = { via: "capability" | "source" } | null;

async function authorizeBlob(ctx: BaseCtx, dir: BlobDir, blobId: string | null): Promise<BlobAuthz> {
  const { req, res, auth, url, pathname, method } = ctx;
  const capSecret = ctx.capabilityKeys;
  const capToken = headerValue(req, CAPABILITY_HEADER);
  if (capSecret && capToken) {
    const claims = await verifyBlobTransferCapability(
      capToken,
      capSecret,
      dir === "read" ? { dir, id: blobId ?? "" } : { dir },
    );
    if (!claims || !ctx.tenant || claims.tenant !== ctx.tenant.id) {
      req.resume();
      sendJson(res, 403, { error: "forbidden", message: "blob-transfer capability token not valid for this transfer" });
      return null;
    }
    if (!(await ctx.app.authorizesCapabilityScope(claims))) {
      req.resume();
      sendJson(res, 403, {
        error: "forbidden",
        message: "the acting user is not currently authorized for this conversation",
      });
      return null;
    }
    if (
      dir === "read" &&
      (claims.audienceScopeId !== undefined || claims.sourceChannelId !== undefined) &&
      !(await verifySurfaceAccessOrReject(
        ctx,
        claims,
        claims.audienceScopeId !== undefined,
        claims.sourceChannelId,
        claims.sourceChannelId,
        "this download requires an all-internal conversation",
        "blob-download: room audience directory lookup",
      ))
    ) {
      req.resume();
      return null;
    }
    return { via: "capability" };
  }
  const tail = method === "POST" ? (headerValue(req, "x-content-sha256") ?? "") : "";
  if (
    !(await verifyOrReject(
      req,
      res,
      ctx.signingKeys,
      auth,
      canonicalPayload(method, pathname + url.search, tail),
      false,
      ctx.allowUnsignedSourceAuth,
    ))
  ) {
    req.resume();
    return null;
  }
  return { via: "source" };
}

async function putBlob(ctx: BaseCtx): Promise<void> {
  const { req, res } = ctx;
  const declaredSha = headerValue(req, "x-content-sha256") ?? "";
  if (ctx.deps.signingSecret && !headerValue(req, CAPABILITY_HEADER) && !SHA256_HEX.test(declaredSha)) {
    req.resume();
    return sendJson(res, 400, { error: "bad_request", message: "x-content-sha256 (hex sha-256) required" });
  }
  const authz = await authorizeBlob(ctx, "write", null);
  if (!authz) return;
  const info = await stageRequestBlob(
    ctx,
    authz.via === "capability" ? MAX_STAGE_BLOB_BYTES : MAX_BLOB_BYTES,
    declaredSha,
  );
  if (info) return sendJson(res, 200, { blobId: info.blobId, sizeBytes: info.sizeBytes });
}

async function stageRequestBlob(ctx: BaseCtx, maxBytes: number, sha256: string): Promise<BlobInfo | null> {
  const { req, res, deps } = ctx;
  extendBodyDeadline(req, STAGE_UPLOAD_DEADLINE_MS);
  const body = new PassThrough();
  finished(req, (error) => error && body.destroy(error));
  relayStream(req, body);
  try {
    return await deps.blobTransfer.put(body, { maxBytes, ...(sha256 ? { expectedSha256: sha256 } : {}) });
  } catch (e) {
    req.unpipe(body);
    req.resume();
    if (e instanceof BlobTooLargeError) sendJson(res, 413, { error: "payload_too_large", message: e.message });
    else if (e instanceof BlobHashMismatchError) sendJson(res, 400, { error: "hash_mismatch", message: e.message });
    else throw e;
    return null;
  }
}

export function browserUploadFields(ctx: ApiCtx): { name: string; mimetype: string } {
  const contentType = ctx.req.headers["content-type"];
  return {
    name: ctx.url.searchParams.get("name")?.trim() || "file",
    mimetype: typeof contentType === "string" ? contentType : "application/octet-stream",
  };
}

function browserUploadSha(ctx: ApiCtx): string | null {
  const { req, res, url } = ctx;
  if (!usesBrowserSession(req, { browser: true })) {
    sendJson(res, 401, { error: "unauthorized", message: "a sign-in session for this organization is required" });
    return null;
  }
  const sha256 = url.searchParams.get("sha") ?? "";
  if (SHA256_HEX.test(sha256)) return sha256;
  req.resume();
  sendJson(res, 400, { error: "bad_request", message: "sha (hex sha-256) required" });
  return null;
}

export async function stageBrowserUpload(ctx: ApiCtx): Promise<BlobInfo | null> {
  const sha256 = browserUploadSha(ctx);
  return sha256 ? stageRequestBlob(ctx, MAX_BLOB_BYTES, sha256) : null;
}

async function putBrowserBlob(ctx: ApiCtx): Promise<void> {
  const staged = await stageBrowserUpload(ctx);
  if (staged) return sendJson(ctx.res, 200, { blobId: staged.blobId, sizeBytes: staged.sizeBytes });
}

async function getBlob(ctx: BaseCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const id = params.id!;
  if (!(await authorizeBlob(ctx, "read", id))) return;
  const blob = await deps.blobTransfer.open(id);
  if (!blob) return sendJson(res, 404, { error: "not_found" });
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(blob.sizeBytes) });
  relayStream(blob.stream, res);
  return;
}

async function recheckBrowserSession(
  ctx: ApiCtx,
): Promise<{ status: 401 | 403 | 503; error: string; message: string } | null> {
  return ctx.recheckBrowserSession ? ctx.recheckBrowserSession() : null;
}

async function withStagedFile<T>(
  ctx: ApiCtx,
  admit: () => Promise<T | undefined>,
  use: (data: Readable, admitted: T) => Promise<void>,
): Promise<void> {
  const { req, res, deps } = ctx;
  const sha256 = browserUploadSha(ctx);
  if (!sha256) return;
  const admitted = await admit();
  if (admitted === undefined) return void req.resume();
  const staged = await stageRequestBlob(ctx, MAX_BLOB_BYTES, sha256);
  if (!staged) return;
  return withCleanup(
    async () => {
      const denied = await recheckBrowserSession(ctx);
      if (denied) return sendJson(res, denied.status, { error: denied.error, message: denied.message });
      const opened = await deps.blobTransfer.open(staged.blobId);
      if (!opened) return sendJson(res, 404, { error: "not_found", message: "staged blob not found" });
      try {
        await use(opened.stream, admitted);
      } catch (e) {
        if (!(e instanceof ByteSourceTooLargeError)) throw e;
        sendJson(res, 413, { error: "payload_too_large", message: e.message });
      } finally {
        opened.stream.destroy();
      }
    },
    () => deps.blobTransfer.delete(staged.blobId),
  );
}

function uploadFile(ctx: ApiCtx): Promise<void> {
  const { res, app, url } = ctx;
  const { name, mimetype } = browserUploadFields(ctx);
  const scopeId = (url.searchParams.get("scope") || undefined) as ScopeId | undefined;
  return withStagedFile(
    ctx,
    async () => true,
    async (data) => {
      const file = await app.uploadFileForViewer(tenantOf(ctx), ctx.actor!.p, {
        ...(scopeId ? { scopeId } : {}),
        name,
        mimetype,
        data,
      });
      if (!file) return sendJson(res, 403, { error: "forbidden", message: "you can only upload to your own contexts" });
      return sendJson(res, 200, { file });
    },
  );
}

const EDIT_REFUSALS = {
  unauthorized: [401, "a sign-in session for this organization is required"],
  not_found: [404, "no file with that ID that you can open"],
  forbidden: [403, "only people who manage this file's home can edit it"],
  unsupported_media_type: [415, "this file type cannot be edited in place"],
  precondition_required: [428, "an If-Match header with the file's ETag is required to save"],
  invalid_if_match: [400, "If-Match must be * or one or more quoted entity-tags"],
  weak_validator: [412, "a strong ETag is required to save; weak entity-tags (W/...) cannot satisfy If-Match"],
  precondition_failed: [412, "If-Match must include a matching strong entity-tag"],
  stale: [
    412,
    "this file changed after you opened it. Copy your edits, then reopen it to work from the latest version",
  ],
  edit_expired: [503, "the save took too long to complete; try saving again"],
} as const;

function editFile(ctx: ApiCtx): Promise<void> {
  const { req, res, app, params } = ctx;
  const refuse = (why: keyof typeof EDIT_REFUSALS): undefined => {
    const [status, message] = EDIT_REFUSALS[why];
    sendJson(res, status, { error: why, message });
  };
  return withStagedFile(
    ctx,
    async () => {
      const save = await app.editFileForViewer(
        tenantOf(ctx),
        params.id!,
        ctx.actor!.p,
        headerValue(req, "if-match"),
        ctx.actor!.imp,
        async () => (await recheckBrowserSession(ctx)) === null,
      );
      return typeof save === "string" ? refuse(save) : save;
    },
    async (data, save) => {
      const edited = await save(data);
      if (typeof edited === "string") return refuse(edited);
      res.setHeader("etag", edited.etag);
      res.setHeader("cache-control", "private, no-store, no-transform");
      return sendJson(res, 200, { file: edited.file });
    },
  );
}

export const browserUploadRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/web/blobs",
    browser: "embed",
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: putBrowserBlob,
  },
  {
    method: "POST",
    path: "/v1/files/upload",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: uploadFile,
  },
  {
    method: "PUT",
    path: "/v1/files/:id/content",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: editFile,
  },
];

export const blobRoutes: ReadonlyArray<Route<BaseCtx>> = [
  { method: "POST", path: "/v1/blobs", actor: "system", auth: "either", handle: putBlob },
  { method: "GET", path: "/v1/blobs/:id", auth: "either", handle: getBlob },
];
