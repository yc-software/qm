import { relayStream } from "../../../plugins/chassis/src/http.ts";
import { isDrivePath, type DriveChange, type DriveRefusal, type DriveRevision } from "../../drive/drive-store.ts";
import { errMessage } from "../../util/errors.ts";
import { mimeFromName } from "../../core/attachments.ts";
import {
  contentDispositionAttachment,
  contentTypeWithUtf8Charset,
  sendJson,
  UNTRUSTED_CONTENT_SANDBOX_CSP,
} from "../http.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { isObj, principalOf } from "./shared.ts";

const PAGE = 200;

const REFUSAL_STATUS: Record<DriveRefusal, number> = {
  invalid_path: 400,
  conflict: 409,
  not_found: 404,
  read_only: 403,
};

async function driveOf(ctx: ApiCtx, from: "query" | "body") {
  const principalId = principalOf(ctx, from);
  if (!principalId) return null;
  const drive = await ctx.app.botDrive(tenantOf(ctx), principalId, ctx.params.id!);
  if (!drive)
    sendJson(ctx.res, 404, { error: "not_found", ...(await ctx.app.sessionUnavailable(ctx.params.id!, principalId)) });
  return drive ? { drive } : null;
}

async function named(ctx: ApiCtx, revisions: readonly DriveRevision[]) {
  const people = await ctx.app.directoryMembersFor([...new Set(revisions.map((revision) => revision.actor))]);
  return revisions.map((revision) => ({
    ...revision,
    actorName: people.get(revision.actor)?.displayName ?? "Someone",
  }));
}

async function listDrive(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "query");
  if (!bound) return;
  const after = ctx.url.searchParams.get("after") ?? undefined;
  const files = await bound.drive.list({ ...(after ? { after } : {}), limit: PAGE + 1 });
  const page = files.slice(0, PAGE);
  sendJson(ctx.res, 200, {
    files: await named(ctx, page),
    ...(files.length > PAGE ? { next: page.at(-1)!.path } : {}),
  });
}

async function driveHistory(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "query");
  if (!bound) return;
  const path = ctx.url.searchParams.get("path") ?? "";
  if (!isDrivePath(path)) return sendJson(ctx.res, 400, { error: "invalid_path" });
  const before = Number(ctx.url.searchParams.get("before") ?? "");
  const revisions = await bound.drive.history(path, {
    ...(Number.isSafeInteger(before) && before > 0 ? { before } : {}),
    limit: PAGE + 1,
  });
  const page = revisions.slice(0, PAGE);
  sendJson(ctx.res, 200, {
    revisions: await named(ctx, page),
    ...(revisions.length > PAGE ? { next: page.at(-1)!.seq } : {}),
  });
}

async function driveContent(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "query");
  if (!bound) return;
  const path = ctx.url.searchParams.get("path") ?? "";
  if (!isDrivePath(path)) return sendJson(ctx.res, 400, { error: "invalid_path" });
  const seq = Number(ctx.url.searchParams.get("seq") ?? "");
  const opened = await bound.drive.open(path, Number.isSafeInteger(seq) && seq > 0 ? seq : undefined);
  if (!opened) return sendJson(ctx.res, 404, { error: "not_found" });
  ctx.res.writeHead(200, {
    "content-type": contentTypeWithUtf8Charset(mimeFromName(path)),
    "content-length": String(opened.revision.size),
    "content-disposition": contentDispositionAttachment(path.split("/").at(-1)!, "inline"),
    "content-security-policy": UNTRUSTED_CONTENT_SANDBOX_CSP,
    "x-content-type-options": "nosniff",
    etag: `"${opened.revision.etag}"`,
  });
  relayStream(opened.stream, ctx.res, {
    onError: (error) => console.warn(`[drive] ${path} stream ended early: ${errMessage(error)}`),
  });
}

function changeOf(raw: unknown): DriveChange | null {
  if (!isObj(raw) || typeof raw.opId !== "string" || !raw.opId || typeof raw.path !== "string") return null;
  const base = {
    opId: raw.opId,
    path: raw.path,
    ...(typeof raw.baseEtag === "string" || raw.baseEtag === null ? { baseEtag: raw.baseEtag } : {}),
  };
  if (typeof raw.text === "string") return { ...base, content: Buffer.from(raw.text, "utf8") };
  if (raw.delete === true) return { ...base, delete: true };
  if (Number.isSafeInteger(raw.restoreSeq)) return { ...base, restoreSeq: raw.restoreSeq as number };
  return null;
}

async function commitDrive(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "body");
  if (!bound) return;
  const change = changeOf(ctx.body);
  if (!change)
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "a save needs opId, path and one of text, delete or restoreSeq",
    });
  const result = await bound.drive.commit(change);
  if (result.ok) return sendJson(ctx.res, 200, { revision: result.revision });
  sendJson(ctx.res, REFUSAL_STATUS[result.reason], {
    error: result.reason,
    ...(result.head ? { head: result.head } : {}),
  });
}

export const driveRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/sessions/:id/drive", browser: true, auth: "source", handle: listDrive },
    { method: "GET", path: "/v1/sessions/:id/drive/history", browser: true, auth: "source", handle: driveHistory },
    { method: "GET", path: "/v1/sessions/:id/drive/content", browser: true, auth: "source", handle: driveContent },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/sessions/:id/drive", browser: true, auth: "source", handle: commitDrive },
  ]),
];
