import parseRange from "range-parser";
import { relayStream } from "../../../plugins/chassis/src/http.ts";
import { errMessage } from "../../util/errors.ts";
import {
  contentTypeWithUtf8Charset,
  frameAncestorsDirective,
  sendJson,
  sendRedirect,
  UNTRUSTED_CONTENT_SANDBOX_CSP,
} from "../http.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { isOwnScopeBotWork, loadsScopeContext } from "../../resolution/context-filter.ts";
import { deliveryReadAudience, internalDeliveryAudience } from "../../auth/self-read-audience.ts";
import { clampLimit, encodeCursor, type FileArtifact, type ListOwnedOptions } from "../../files/file-artifact-store.ts";
import { toFileItem, type FileListPage } from "../app-types.ts";
import { samePerson } from "../../directory/person.ts";
import { parseScopeId, type ScopeId } from "../../types.ts";
import type { Tenant } from "../../tenants/context.ts";

type FileListItem = FileListPage["owned"][number];

const PLAYGROUND_CSP = [
  "sandbox allow-scripts allow-pointer-lock",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "worker-src blob:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function viewerOf(ctx: ApiCtx): string | null {
  const viewer = ctx.capability?.actorId ?? ctx.actor?.p;
  if (!viewer) sendJson(ctx.res, 401, { error: "capability_required" });
  return viewer ?? null;
}

function singleRange(header: string | undefined) {
  if (!header) return undefined;
  return (sizeBytes: number) => {
    const ranges = parseRange(sizeBytes, header, { combine: true });
    return Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1 ? ranges[0] : undefined;
  };
}

function isRoomViewerOwned(
  ownerScopeId: ScopeId,
  viewer: string,
  roomScope: ScopeId,
  ownScopeBotWork: boolean,
): boolean {
  if (ownerScopeId === roomScope) return true;
  if (ownScopeBotWork) return false;
  const parsed = parseScopeId(ownerScopeId);
  return parsed.kind === "personal" && samePerson(parsed.ref, viewer);
}

async function canReadRoomFiles(ctx: ApiCtx, viewer: string, roomScope: ScopeId): Promise<boolean> {
  if (!ctx.deps.files || !ctx.deps.acl) return false;
  if (ctx.deps.identity && !ctx.deps.identity.isInternal(ctx.deps.identity.classify(viewer))) return false;
  return ctx.app.belongsToScope(viewer, roomScope);
}

async function roomFileArtifact(
  ctx: ApiCtx,
  tenant: Tenant,
  id: string,
  viewer: string,
  roomScope: ScopeId,
  ownScopeBotWork: boolean,
): Promise<FileArtifact | null> {
  if (!(await canReadRoomFiles(ctx, viewer, roomScope))) return null;
  const art = await ctx.deps.files.get(id);
  if (!art || !loadsScopeContext(viewer, art.ownerScopeId, ownScopeBotWork)) return null;
  if (art.ownerScopeId === roomScope) return art;
  const grants = await ctx.deps.acl.grantsFor(tenant, art.ownerScopeId, art.id);
  if (grants.some((g) => g.granteeScopeId === roomScope)) return art;
  if (
    ctx.capability &&
    internalDeliveryAudience(ctx.capability) &&
    art.createdInScope === roomScope &&
    (await ctx.app.fileForViewer(tenant, id, viewer, ownScopeBotWork))
  ) {
    return art;
  }
  return null;
}

export async function listFilesForRequest(
  ctx: ApiCtx,
  viewer: string,
  opts?: ListOwnedOptions,
  requestedScope?: ScopeId,
): Promise<FileListPage> {
  const tenant = tenantOf(ctx);
  const ownScopeBotWork = isOwnScopeBotWork(ctx.capability);
  const { inOwnPrivate, roomScope } = deliveryReadAudience(ctx.capability, viewer);
  if (inOwnPrivate) {
    return ctx.app.listFilesForViewer(tenant, viewer, opts, requestedScope, ownScopeBotWork);
  }
  if (
    !roomScope ||
    (requestedScope && requestedScope !== roomScope) ||
    !(await canReadRoomFiles(ctx, viewer, roomScope))
  ) {
    return { owned: [], shared: [] };
  }
  const limit = clampLimit(opts?.limit);
  const pageOpts: ListOwnedOptions = { ...opts, limit };
  const internalRoom = Boolean(ctx.capability && internalDeliveryAudience(ctx.capability));
  const [createdInRoom, roomHandles] = await Promise.all([
    internalRoom
      ? ctx.app.listFilesForViewer(tenant, viewer, pageOpts, roomScope, ownScopeBotWork)
      : Promise.resolve<FileListPage>({ owned: [], shared: [] }),
    ctx.deps.acl.handlesFor(tenant, [roomScope]),
  ]);
  const roomPage = await ctx.deps.files.listDocuments(
    [roomScope],
    roomHandles.map((h) => ({ ownerScopeId: h.ownerScopeId, id: h.fileId })),
    pageOpts,
  );
  if (!internalRoom) {
    const visible = roomPage.files.filter((art) => loadsScopeContext(viewer, art.ownerScopeId, ownScopeBotWork));
    return {
      owned: visible
        .filter((art) => isRoomViewerOwned(art.ownerScopeId, viewer, roomScope, ownScopeBotWork))
        .map(toFileItem),
      shared: visible
        .filter((art) => !isRoomViewerOwned(art.ownerScopeId, viewer, roomScope, ownScopeBotWork))
        .map(toFileItem),
      ...(roomPage.nextCursor ? { nextCursor: roomPage.nextCursor } : {}),
    };
  }
  const byId = new Map<string, { item: FileListItem; owned: boolean }>();
  for (const item of createdInRoom.owned) byId.set(item.id, { item, owned: true });
  for (const item of createdInRoom.shared) {
    if (!byId.has(item.id)) byId.set(item.id, { item, owned: false });
  }
  for (const art of roomPage.files) {
    if (!loadsScopeContext(viewer, art.ownerScopeId, ownScopeBotWork) || byId.has(art.id)) continue;
    byId.set(art.id, {
      item: toFileItem(art),
      owned: isRoomViewerOwned(art.ownerScopeId, viewer, roomScope, ownScopeBotWork),
    });
  }
  const sorted = [...byId.values()].sort((a, b) => {
    if (b.item.createdAt !== a.item.createdAt) return b.item.createdAt - a.item.createdAt;
    if (a.item.id === b.item.id) return 0;
    return a.item.id < b.item.id ? 1 : -1;
  });
  const slice = sorted.slice(0, limit);
  const hasMore = sorted.length > limit || Boolean(createdInRoom.nextCursor) || Boolean(roomPage.nextCursor);
  const last = slice[slice.length - 1]?.item;
  return {
    owned: slice.filter((entry) => entry.owned).map((entry) => entry.item),
    shared: slice.filter((entry) => !entry.owned).map((entry) => entry.item),
    ...(hasMore && last ? { nextCursor: encodeCursor(last as unknown as FileArtifact) } : {}),
  };
}

async function fileForRequest(ctx: ApiCtx, id: string, viewer: string): Promise<FileListItem | null> {
  const tenant = tenantOf(ctx);
  const ownScopeBotWork = isOwnScopeBotWork(ctx.capability);
  const { inOwnPrivate, roomScope } = deliveryReadAudience(ctx.capability, viewer);
  if (inOwnPrivate) return ctx.app.fileForViewer(tenant, id, viewer, ownScopeBotWork);
  if (!roomScope) return null;
  const art = await roomFileArtifact(ctx, tenant, id, viewer, roomScope, ownScopeBotWork);
  return art ? toFileItem(art) : null;
}

export async function openFileForRequest(ctx: ApiCtx, id: string, viewer: string, rangeHeader?: string) {
  const tenant = tenantOf(ctx);
  const ownScopeBotWork = isOwnScopeBotWork(ctx.capability);
  const { inOwnPrivate, roomScope } = deliveryReadAudience(ctx.capability, viewer);
  const pickRange = singleRange(rangeHeader);
  if (inOwnPrivate) return ctx.app.openFileForViewer(tenant, id, viewer, ownScopeBotWork, pickRange);
  if (!roomScope) return null;
  const art = await roomFileArtifact(ctx, tenant, id, viewer, roomScope, ownScopeBotWork);
  if (!art) return null;
  const range = pickRange?.(art.sizeBytes);
  const opened = await ctx.deps.files.open(art.id, range);
  if (!opened) return null;
  return {
    name: art.name,
    mimetype: art.mimetype,
    sizeBytes: opened.sizeBytes,
    stream: opened.stream,
    ...(range ? { range } : {}),
  };
}

async function openForViewer(ctx: ApiCtx, rangeHeader?: string) {
  const viewer = viewerOf(ctx);
  if (!viewer) return null;
  const opened = await openFileForRequest(ctx, ctx.params.id!, viewer, rangeHeader);
  if (!opened) sendJson(ctx.res, 404, { error: "not_found" });
  return opened;
}

function streamFile(ctx: ApiCtx, stream: NodeJS.ReadableStream): void {
  const id = ctx.params.id!;
  relayStream(stream, ctx.res, {
    onError: (error) => console.warn(`[files] file ${id} stream ended early: ${errMessage(error)}`),
  });
}

async function getFile(ctx: ApiCtx): Promise<void> {
  const viewer = viewerOf(ctx);
  if (!viewer) return;
  const file = await fileForRequest(ctx, ctx.params.id!, viewer);
  return file ? sendJson(ctx.res, 200, file) : sendJson(ctx.res, 404, { error: "not_found" });
}

async function getFileContent(ctx: ApiCtx): Promise<void> {
  const opened = await openForViewer(ctx, ctx.req.headers.range);
  if (!opened) return;
  const { range, sizeBytes } = opened;
  const contentType = contentTypeWithUtf8Charset(opened.mimetype);
  const appsDomain = ctx.deps.deployAppsDomain;
  const ancestors = frameAncestorsDirective(appsDomain ? [`*.${appsDomain}`] : []);
  ctx.res.removeHeader("x-frame-options");
  ctx.res.writeHead(range ? 206 : 200, {
    "content-type": contentType,
    "content-length": String(range ? range.end - range.start + 1 : sizeBytes),
    "accept-ranges": "bytes",
    ...(range ? { "content-range": `bytes ${range.start}-${range.end}/${sizeBytes}` } : {}),
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(opened.name)}`,
    "content-security-policy":
      contentType === "application/pdf" ? ancestors : `${UNTRUSTED_CONTENT_SANDBOX_CSP}; ${ancestors}`,
    "x-content-type-options": "nosniff",
  });
  streamFile(ctx, opened.stream);
}

async function getPlayground(ctx: ApiCtx): Promise<void> {
  const opened = await openForViewer(ctx);
  if (!opened) return;
  const contentType = contentTypeWithUtf8Charset(opened.mimetype);
  if (!contentType.toLowerCase().startsWith("text/html")) {
    opened.stream.destroy();
    return sendJson(ctx.res, 415, { error: "not_a_playground" });
  }
  ctx.res.writeHead(200, {
    "content-type": ctx.url.searchParams.get("source") === "1" ? "text/plain; charset=utf-8" : contentType,
    "content-security-policy": PLAYGROUND_CSP,
    "referrer-policy": "no-referrer",
    "x-frame-options": "SAMEORIGIN",
    "x-content-type-options": "nosniff",
  });
  streamFile(ctx, opened.stream);
}

async function getFileByName(ctx: ApiCtx): Promise<void> {
  const { res, url } = ctx;
  const name = url.searchParams.get("name")?.trim();
  if (!name) return sendJson(res, 400, { error: "bad_request", message: "name required" });
  const viewer = viewerOf(ctx);
  if (!viewer) return;
  let cursor: string | undefined;
  do {
    const listed = await listFilesForRequest(ctx, viewer, {
      limit: 200,
      name,
      ...(cursor ? { cursor } : {}),
    });
    const newest = [...listed.owned, ...listed.shared]
      .filter((file) => file.openable)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (newest) return sendRedirect(res, `/api/files/${encodeURIComponent(newest.id)}/content`);
    cursor = listed.nextCursor;
  } while (cursor);
  return sendJson(res, 404, { error: "not_found" });
}

export const fileContentRoutes: Route[] = withActor("query.viewer", [
  { method: "GET", path: "/v1/files/by-name/content", browser: true, auth: "source", handle: getFileByName },
  { method: "GET", path: "/v1/files/:id", browser: true, auth: "either", handle: getFile },
  { method: "GET", path: "/v1/files/:id/content", browser: true, auth: "either", handle: getFileContent },
  { method: "GET", path: "/v1/playgrounds/:id", browser: true, auth: "source", handle: getPlayground },
]);
