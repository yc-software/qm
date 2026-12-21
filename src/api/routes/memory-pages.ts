import { sendJson } from "../http.ts";
import { PageChanged, renderPageIndex, type MemoryPage } from "../../memory/pages.ts";
import { EditInvalid } from "../../personas/bot-memory-edit.ts";
import { botPageAccess } from "../../personas/bot-memory.ts";
import { parseScopeId, type ScopeId } from "../../types.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { isObj } from "../../util/objects.ts";
import { audit } from "./shared.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";

const summary = ({ body: _body, scope: _scope, ...page }: MemoryPage) => page;

async function access(ctx: ApiCtx) {
  const { res, url, method, body, deps } = ctx;
  const sent = isObj(body) ? body.principalId : undefined;
  const principalId = method === "GET" ? url.searchParams.get("principalId") : sent;
  if (typeof principalId !== "string" || !principalId) {
    sendJson(res, 400, { error: "bad_request", message: "principalId required" });
    return undefined;
  }
  const scope = (url.searchParams.get("scope") ?? "") as ScopeId;
  const { kind, ref } = parseScopeId(scope);
  const grant =
    kind === "persona" && ref && ctx.app.personas
      ? await botPageAccess(deps.featureFlags, ctx.app.personas, principalId, ref)
      : null;
  if (!grant || scope !== grant.scope) {
    sendJson(res, 404, { error: "not_found", message: "This Bot has no memory pages." });
    return undefined;
  }
  const { writable } = grant;
  if (method !== "GET" && !writable) {
    sendJson(res, 403, { error: "forbidden", message: "Only this Bot's owners and editors can change its memory." });
    return undefined;
  }
  audit(ctx, {
    principalId,
    action: method === "GET" ? "memory.pages.read" : "memory.pages.update",
    resource: "memory",
    scopeLabel: scope,
  });
  return { principalId, scope, writable, store: deps.memoryPages.forTenant(tenantOf(ctx)) };
}

async function listPages(ctx: ApiCtx): Promise<void> {
  const who = await access(ctx);
  if (!who) return;
  const [pages, edits] = await Promise.all([who.store.list(who.scope), who.writable ? who.store.edits(who.scope) : []]);
  const index = renderPageIndex(pages);
  sendJson(ctx.res, 200, {
    scopeId: who.scope,
    index: index.text,
    omitted: index.omitted,
    writable: who.writable,
    pages: pages.toSorted((a, b) => b.updatedAt - a.updatedAt).map(summary),
    edits,
  });
}

async function getPage(ctx: ApiCtx): Promise<void> {
  const who = await access(ctx);
  if (!who) return;
  const slug = ctx.params.slug!;
  const asked = ctx.url.searchParams.get("version");
  const version = asked === null ? undefined : Number(asked);
  if (version !== undefined && !(Number.isInteger(version) && version >= 1))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "version must be a whole number from 1" });
  const page = await who.store.get(who.scope, slug, version);
  if (!page)
    return sendJson(ctx.res, 404, {
      error: "not_found",
      message: version === undefined ? `There is no page ${slug}.` : "That version of this page is gone.",
    });
  const [pages, revisions] = await Promise.all([who.store.list(who.scope), who.store.revisions(who.scope, slug)]);
  sendJson(ctx.res, 200, {
    page,
    linkedFrom: pages.filter((p) => p.links.includes(slug)).map((p) => p.slug),
    revisions,
  });
}

async function listEdits(ctx: ApiCtx): Promise<void> {
  const who = await access(ctx);
  if (!who) return;
  if (!who.writable)
    return sendJson(ctx.res, 403, { error: "forbidden", message: "Only this Bot's owners and editors see its edits." });
  sendJson(ctx.res, 200, { edits: await who.store.edits(who.scope) });
}

async function createEdit(ctx: ApiCtx): Promise<void> {
  const who = await access(ctx);
  if (!who) return;
  const text = isObj(ctx.body) ? ctx.body.text : undefined;
  if (typeof text !== "string")
    return sendJson(ctx.res, 400, { error: "bad_request", message: "Type what the Bot should remember or forget." });
  try {
    sendJson(ctx.res, 201, await ctx.deps.botMemoryJobs.edit(tenantOf(ctx), who.scope, text, who.principalId));
  } catch (e) {
    if (e instanceof PageChanged) return sendJson(ctx.res, 409, { error: "conflict", message: e.message });
    if (e instanceof EditInvalid) return sendJson(ctx.res, 400, { error: "bad_request", message: e.message });
    reportFailure(`bot memory: edit ${who.scope}`, e);
    sendJson(ctx.res, 502, { error: "edit_failed", message: `The edit couldn't be applied: ${errMessage(e)}` });
  }
}

async function removeEdit(ctx: ApiCtx): Promise<void> {
  const who = await access(ctx);
  if (!who) return;
  if (!(await who.store.removeEdit(who.scope, ctx.params.id!, who.principalId)))
    return sendJson(ctx.res, 404, { error: "not_found", message: "That edit is no longer in force." });
  ctx.res.writeHead(204).end();
}

export const memoryPagesRoutes: Route<ApiCtx>[] = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/memory/pages", browser: true, auth: "source", handle: listPages },
    { method: "GET", path: "/v1/memory/pages/:slug", browser: true, auth: "source", handle: getPage },
    { method: "GET", path: "/v1/memory/edits", browser: true, auth: "source", handle: listEdits },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/memory/edits", browser: true, auth: "source", handle: createEdit },
    { method: "DELETE", path: "/v1/memory/edits/:id", browser: true, auth: "source", handle: removeEdit },
  ]),
];
