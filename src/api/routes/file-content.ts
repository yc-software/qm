import parseRange from "range-parser";
import { relayStream, withVary } from "../../../plugins/chassis/src/http.ts";
import { fileMimeType } from "../../files/file-artifact-store.ts";
import { errMessage } from "../../util/errors.ts";
import {
  contentTypeWithUtf8Charset,
  frameAncestorsDirective,
  headerValue,
  sendJson,
  sendRedirect,
  UNTRUSTED_CONTENT_SANDBOX_CSP,
} from "../http.ts";
import { tenantOf, usesBrowserSession, withActor, type ApiCtx, type Route } from "./route.ts";
import { isOwnScopeBotWork } from "../../resolution/context-filter.ts";

const JAVASCRIPT_MIME_ESSENCES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

function fileContentType(mimetype: string): string {
  const mime = fileMimeType(mimetype);
  return contentTypeWithUtf8Charset(JAVASCRIPT_MIME_ESSENCES.has(mime.essence) ? "text/plain" : mime.toString());
}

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

function singleRange(header: string | undefined, ifRange?: string) {
  if (!header) return undefined;
  const guard = ifRange?.trim();
  return (sizeBytes: number, etag: string) => {
    if (guard && guard !== etag) return undefined;
    const ranges = parseRange(sizeBytes, header, { combine: true });
    return Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1 ? ranges[0] : undefined;
  };
}

async function openForViewer(ctx: ApiCtx, rangeHeader?: string, withEditing?: boolean, ifRangeHeader?: string) {
  const viewer = viewerOf(ctx);
  if (!viewer) return null;
  const opened = await ctx.app.openFileForViewer(
    tenantOf(ctx),
    ctx.params.id!,
    viewer,
    isOwnScopeBotWork(ctx.capability),
    singleRange(rangeHeader, ifRangeHeader),
    ctx.capability,
    withEditing,
  );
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
  const file = await ctx.app.fileForViewer(
    tenantOf(ctx),
    ctx.params.id!,
    viewer,
    isOwnScopeBotWork(ctx.capability),
    ctx.capability,
    usesBrowserSession(ctx.req, { browser: true }),
  );
  return file ? sendJson(ctx.res, 200, file) : sendJson(ctx.res, 404, { error: "not_found" });
}

async function getFileContent(ctx: ApiCtx): Promise<void> {
  const opened = await openForViewer(
    ctx,
    ctx.req.headers.range,
    ctx.req.headers["x-file-editable"] !== undefined && usesBrowserSession(ctx.req, { browser: true }),
    headerValue(ctx.req, "if-range"),
  );
  if (!opened) return;
  const { range, sizeBytes } = opened;
  const contentType = fileContentType(opened.mimetype);
  const appsDomain = ctx.deps.deployAppsDomain;
  const ancestors = frameAncestorsDirective(appsDomain ? [`*.${appsDomain}`] : []);
  ctx.res.removeHeader("x-frame-options");
  ctx.res.writeHead(range ? 206 : 200, {
    "content-type": contentType,
    "content-length": String(range ? range.end - range.start + 1 : sizeBytes),
    "accept-ranges": "bytes",
    "cache-control": opened.editable ? "private, no-cache, no-transform" : "private, no-cache",
    vary: withVary(ctx.res, "x-file-editable"),
    etag: opened.etag,
    ...(opened.editable ? { "x-file-editable": "1" } : {}),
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
  const contentType = fileContentType(opened.mimetype);
  if (!contentType.toLowerCase().startsWith("text/html")) {
    opened.stream.destroy();
    return sendJson(ctx.res, 415, { error: "not_a_playground" });
  }
  ctx.res.writeHead(200, {
    "content-type": ctx.url.searchParams.get("source") === "1" ? "text/plain; charset=utf-8" : contentType,
    "cache-control": "private, no-cache",
    "content-security-policy": PLAYGROUND_CSP,
    "referrer-policy": "no-referrer",
    "x-frame-options": "SAMEORIGIN",
    "x-content-type-options": "nosniff",
  });
  streamFile(ctx, opened.stream);
}

async function getFileByName(ctx: ApiCtx): Promise<void> {
  const { res, app, url } = ctx;
  const name = url.searchParams.get("name")?.trim();
  if (!name) return sendJson(res, 400, { error: "bad_request", message: "name required" });
  const viewer = viewerOf(ctx);
  if (!viewer) return;
  let cursor: string | undefined;
  do {
    const listed = await app.listFilesForViewer(
      tenantOf(ctx),
      viewer,
      {
        limit: 200,
        name,
        ...(cursor ? { cursor } : {}),
      },
      undefined,
      isOwnScopeBotWork(ctx.capability),
      ctx.capability,
    );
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
