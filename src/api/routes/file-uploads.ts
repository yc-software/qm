import { readFile } from "node:fs/promises";
import { sendJson } from "../http.ts";
import { fileWebUrl } from "../../util/conversation-links.ts";
import { scopeId, type ScopeId } from "../../types.ts";
import { FileUploadError } from "../../files/file-upload-store.ts";
import { selfReadAudience } from "../../auth/self-read-audience.ts";
import { isObj, audit } from "./shared.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";

type Uploads = NonNullable<ApiCtx["deps"]["fileUploads"]>;
type Upload = NonNullable<Awaited<ReturnType<Uploads["get"]>>>;

const uploadScope = (capability: ApiCtx["capability"], actorId: string): ScopeId | null | undefined => {
  if (!capability) return undefined;
  const { inOwnPrivate, roomScope } = selfReadAudience(capability, actorId);
  return inOwnPrivate ? capability.scopeId : (roomScope ?? null);
};

const scopeAuthorized = ({ app, capability }: ApiCtx, actorId: string, scope: ScopeId): Promise<boolean> =>
  capability ? app.authorizesAudienceScope(capability, scope) : app.belongsToScope(actorId, scope);

const visible = async (ctx: ApiCtx, actorId: string, upload: Upload) => {
  const allowedScope = uploadScope(ctx.capability, actorId);
  if (allowedScope === null || (allowedScope !== undefined && upload.scopeId !== allowedScope)) return false;
  return upload.actorId === actorId && (await scopeAuthorized(ctx, actorId, upload.scopeId));
};

const unfinished = async (ctx: ApiCtx, uploads: Uploads, actorId: string) => {
  const rows = await uploads.list(actorId);
  const allowedScope = uploadScope(ctx.capability, actorId);
  if (allowedScope === null) return { uploads: [], elsewhere: rows.length };
  const candidates = rows.filter(
    (row) => row.actorId === actorId && (allowedScope === undefined || row.scopeId === allowedScope),
  );
  if (candidates.length === 0) return { uploads: [], elsewhere: rows.length };
  const scopes = [...new Set(candidates.map((row) => row.scopeId))];
  let allowed: Map<ScopeId, boolean>;
  if (ctx.capability) {
    const scope = scopes[0]!;
    allowed = new Map([[scope, await ctx.app.authorizesAudienceScope(ctx.capability, scope)]]);
  } else if (scopes.length === 1) {
    const scope = scopes[0]!;
    allowed = new Map([[scope, await ctx.app.belongsToScope(actorId, scope)]]);
  } else {
    allowed = await ctx.app.belongsToScopes(tenantOf(ctx), actorId, scopes);
  }
  const shown = candidates
    .filter((row) => allowed.get(row.scopeId))
    .map((row) => ({
      id: row.id,
      name: row.name,
      sizeBytes: row.sizeBytes,
      state: row.state,
      createdAt: row.createdAt,
      lastActivityAt: row.lastActivityAt,
      expiresAt: row.expiresAt,
    }));
  return { uploads: shown, elsewhere: rows.length - shown.length };
};

const uploadRoute =
  (handle: (ctx: ApiCtx, uploads: Uploads, actorId: string) => Promise<void>) =>
  async (ctx: ApiCtx): Promise<void> => {
    const { res, deps, capability, actor } = ctx;
    const uploads = deps.fileUploads;
    if (!uploads) return sendJson(res, 501, { error: "not_configured", message: "direct uploads require S3" });
    const actorId = capability?.actorId ?? actor?.p;
    if (!actorId) return sendJson(res, 401, { error: "actor_required" });
    try {
      return await handle(ctx, uploads, actorId);
    } catch (error) {
      if (!(error instanceof FileUploadError)) throw error;
      return sendJson(res, error.status, {
        error: error.code,
        message: error.message,
        ...(error.code === "upload_quota" ? await unfinished(ctx, uploads, actorId) : {}),
      });
    }
  };

const ownedUpload = (handle: (ctx: ApiCtx, uploads: Uploads, upload: Upload, actorId: string) => Promise<void>) =>
  uploadRoute(async (ctx, uploads, actorId) => {
    const upload = await uploads.get(ctx.params.id!);
    if (!upload || !(await visible(ctx, actorId, upload))) return sendJson(ctx.res, 404, { error: "not_found" });
    return handle(ctx, uploads, upload, actorId);
  });

const listUploads = uploadRoute(async (ctx, uploads, actorId) =>
  sendJson(ctx.res, 200, await unfinished(ctx, uploads, actorId)),
);

const uploadClient = uploadRoute(async ({ res }) => {
  const script = await readFile(new URL("../../files/upload-client.py", import.meta.url), "utf8");
  res.writeHead(200, { "content-type": "text/x-python; charset=utf-8", "cache-control": "private, max-age=300" });
  res.end(script);
});

const beginUpload = uploadRoute(async (ctx, uploads, actorId) => {
  const { res, capability } = ctx;
  const body = isObj(ctx.body) ? ctx.body : {};
  const allowedScope = uploadScope(capability, actorId);
  if (allowedScope === null) return sendJson(res, 403, { error: "forbidden" });
  const targetScope =
    typeof body.scopeId === "string" ? (body.scopeId as ScopeId) : (allowedScope ?? scopeId("personal", actorId));
  if (
    (allowedScope !== undefined && targetScope !== allowedScope) ||
    !(await scopeAuthorized(ctx, actorId, targetScope))
  )
    return sendJson(res, 403, { error: "forbidden" });
  if (
    typeof body.name !== "string" ||
    !body.name.trim() ||
    body.name.length > 512 ||
    (body.mimetype != null && (typeof body.mimetype !== "string" || body.mimetype.length > 256))
  )
    throw new FileUploadError("name and optional mimetype must be valid strings");
  const upload = await uploads.begin({
    actorId,
    scopeId: targetScope,
    name: body.name,
    mimetype: typeof body.mimetype === "string" ? body.mimetype : "",
    sizeBytes: body.sizeBytes as number,
    checksums: body.checksums as string[],
    ...(body.requestId != null ? { requestId: body.requestId as string } : {}),
  });
  audit(ctx, { principalId: actorId, action: "file.upload.begin", resource: upload.id, scopeLabel: targetScope });
  return sendJson(res, 201, { upload });
});

const getUpload = ownedUpload(async ({ res }, _uploads, upload) => sendJson(res, 200, { upload }));

const signPart = ownedUpload(async ({ res, params }, uploads, upload) =>
  sendJson(res, 200, await uploads.sign(upload.id, Number(params.part))),
);

const completeUpload = ownedUpload(async ({ res, deps, tenant }, uploads, upload, actorId) => {
  const file = await uploads.complete(upload.id);
  audit(
    { deps, tenant },
    { principalId: actorId, action: "file.upload", resource: file.path, scopeLabel: upload.scopeId },
  );
  const url = fileWebUrl(deps.portalUrl ?? deps.publicUrl, file.id);
  return sendJson(res, 200, { file, contentUrl: `/v1/files/${file.id}/content`, ...(url ? { url } : {}) });
});

const abortUpload = ownedUpload(async ({ res, deps, tenant }, uploads, upload, actorId) => {
  await uploads.abort(upload.id);
  audit(
    { deps, tenant },
    { principalId: actorId, action: "file.upload.abort", resource: upload.id, scopeLabel: upload.scopeId },
  );
  return sendJson(res, 200, { ok: true });
});

export const fileUploadRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/files/upload-client",
    actor: "query.viewer",
    auth: "either",
    allowedInExternalRoom: true,
    handle: uploadClient,
  },
  {
    method: "GET",
    path: "/v1/files/uploads",
    actor: "query.viewer",
    auth: "either",
    allowedInExternalRoom: true,
    handle: listUploads,
  },
  {
    method: "GET",
    path: "/v1/files/uploads/:id",
    actor: "query.viewer",
    auth: "either",
    allowedInExternalRoom: true,
    handle: getUpload,
  },
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/files/uploads", auth: "either", allowedInExternalRoom: true, handle: beginUpload },
    {
      method: "POST",
      path: "/v1/files/uploads/:id/parts/:part",
      auth: "either",
      allowedInExternalRoom: true,
      handle: signPart,
    },
    {
      method: "POST",
      path: "/v1/files/uploads/:id/complete",
      auth: "either",
      allowedInExternalRoom: true,
      handle: completeUpload,
    },
    {
      method: "DELETE",
      path: "/v1/files/uploads/:id",
      auth: "either",
      allowedInExternalRoom: true,
      handle: abortUpload,
    },
  ]),
];
