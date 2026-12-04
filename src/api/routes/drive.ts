import { relayStream } from "../../../plugins/chassis/src/http.ts";
import type { DriveChange, DriveRefusal, DriveRevision } from "../../drive/drive-store.ts";
import { errMessage } from "../../util/errors.ts";
import { mimeFromName } from "../../core/attachments.ts";
import { contentTypeWithUtf8Charset, sendJson, UNTRUSTED_CONTENT_SANDBOX_CSP } from "../http.ts";
import { principalOf } from "./personas.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { isObj } from "./shared.ts";

const PAGE = 200;

const REFUSAL_STATUS: Record<DriveRefusal, number> = {
  invalid_path: 400,
  duplicate_path: 400,
  op_reused: 409,
  conflict: 409,
  not_found: 404,
  mass_delete: 422,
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
  const before = Number(ctx.url.searchParams.get("before") ?? "");
  const revisions = await bound.drive.history(ctx.url.searchParams.get("path") ?? "", {
    ...(Number.isInteger(before) && before > 0 ? { before } : {}),
    limit: PAGE,
  });
  sendJson(ctx.res, 200, { revisions: await named(ctx, revisions) });
}

async function driveContent(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "query");
  if (!bound) return;
  const path = ctx.url.searchParams.get("path") ?? "";
  const seq = Number(ctx.url.searchParams.get("seq") ?? "");
  const opened = await bound.drive.open(path, Number.isInteger(seq) && seq > 0 ? seq : undefined);
  if (!opened) return sendJson(ctx.res, 404, { error: "not_found" });
  ctx.res.writeHead(200, {
    "content-type": contentTypeWithUtf8Charset(mimeFromName(path)),
    "content-length": String(opened.revision.size),
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1)!)}`,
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
  if (typeof raw.base64 === "string") return { ...base, content: Buffer.from(raw.base64, "base64") };
  if (raw.delete === true) return { ...base, delete: true };
  if (Number.isInteger(raw.restoreSeq)) return { ...base, restoreSeq: raw.restoreSeq as number };
  return null;
}

async function commitDrive(ctx: ApiCtx): Promise<void> {
  const bound = await driveOf(ctx, "body");
  if (!bound) return;
  const raw = isObj(ctx.body) && Array.isArray(ctx.body.changes) ? ctx.body.changes : [];
  const changes = raw.map(changeOf);
  if (!changes.length || changes.some((change) => change === null))
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "changes need opId, path and one of text, base64, delete or restoreSeq",
    });
  const result = await bound.drive.commit(changes as DriveChange[]);
  if (result.ok) return sendJson(ctx.res, 200, { revisions: result.revisions });
  sendJson(ctx.res, REFUSAL_STATUS[result.reason], {
    error: result.reason,
    path: result.path,
    ...(result.head ? { head: result.head } : {}),
  });
}

export const driveRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/sessions/:id/drive", browser: true, auth: "either", handle: listDrive },
    { method: "GET", path: "/v1/sessions/:id/drive/history", browser: true, auth: "either", handle: driveHistory },
    { method: "GET", path: "/v1/sessions/:id/drive/content", browser: true, auth: "either", handle: driveContent },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/sessions/:id/drive", browser: true, auth: "either", handle: commitDrive },
  ]),
];
