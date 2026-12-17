import { sendJson } from "../http.ts";
import { PageChanged, PageForgotten, PageInvalid, renderPageIndex, type MemoryPage } from "../../memory/pages.ts";
import { atLeast } from "../../personas/persona-schema.ts";
import { parseScopeId, type ScopeId } from "../../types.ts";
import { isObj } from "../../util/objects.ts";
import { audit, requireScopedAdmin } from "./shared.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";

interface PageAccess {
  actorId: string;
  scope: ScopeId;
  writable: boolean;
}

const summary = ({ body: _body, scope: _scope, legacyFactId, ...page }: MemoryPage) => ({
  ...page,
  legacy: legacyFactId !== undefined,
});

async function selfAccess(ctx: ApiCtx): Promise<PageAccess | undefined> {
  const { res, url, method, body } = ctx;
  const sent = isObj(body) ? body.principalId : undefined;
  const principalId = method === "GET" ? url.searchParams.get("principalId") : sent;
  if (typeof principalId !== "string" || !principalId) {
    sendJson(res, 400, { error: "bad_request", message: "principalId required" });
    return undefined;
  }
  const scope = (url.searchParams.get("scope") ?? "") as ScopeId;
  const { kind, ref } = parseScopeId(scope);
  const role = kind === "persona" && ref ? await ctx.app.personas?.role(principalId, ref) : null;
  if (!role) {
    sendJson(res, 404, { error: "not_found" });
    return undefined;
  }
  return { actorId: principalId, scope, writable: atLeast(role, "write") };
}

async function adminAccess(ctx: ApiCtx): Promise<PageAccess | undefined> {
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return undefined;
  if (parseScopeId(authz.scope).kind !== "persona") {
    sendJson(ctx.res, 404, { error: "not_found" });
    return undefined;
  }
  return { actorId: authz.actor.id, scope: authz.scope as ScopeId, writable: true };
}

function pagesRoute(access: (ctx: ApiCtx) => Promise<PageAccess | undefined>) {
  return async (ctx: ApiCtx): Promise<void> => {
    const { res, url, method, body, deps, params } = ctx;
    const who = await access(ctx);
    if (!who) return;
    const store = deps.memoryPages.forTenant(tenantOf(ctx));
    if (!(await deps.featureFlags.enabled("bot_memory", who.scope))) return sendJson(res, 404, { error: "not_found" });
    if (method !== "GET" && !who.writable)
      return sendJson(res, 403, {
        error: "forbidden",
        message: "Only this Bot's owners and editors can change its memory.",
      });
    const slug = params?.slug;
    const writer = { actorId: who.actorId, source: "web" as const };
    const draft = isObj(body) ? body : {};
    audit(ctx, {
      principalId: who.actorId,
      action: method === "GET" ? "memory.pages.read" : "memory.pages.update",
      resource: "memory",
      scopeLabel: who.scope,
    });
    try {
      if (method === "GET" && !slug) {
        const pages = await store.list(who.scope);
        const index = renderPageIndex(pages);
        return sendJson(res, 200, {
          scopeId: who.scope,
          index: index.text,
          omitted: index.omitted,
          pages: pages.toSorted((a, b) => b.updatedAt - a.updatedAt).map(summary),
          writable: who.writable,
        });
      }
      if (method === "POST") return sendJson(res, 201, { page: await store.create(who.scope, draft, writer) });
      if (!slug) return sendJson(res, 404, { error: "not_found" });
      if (method === "GET") {
        const asked = url.searchParams.get("version");
        const version = asked === null ? undefined : Number(asked);
        if (version !== undefined && !(Number.isInteger(version) && version >= 1))
          return sendJson(res, 400, { error: "bad_request", message: "version must be a whole number from 1" });
        const page = await store.get(who.scope, slug, version);
        if (!page) return sendJson(res, 404, { error: "not_found" });
        const linkedFrom = (await store.list(who.scope)).filter((p) => p.links.includes(slug)).map((p) => p.slug);
        return sendJson(res, 200, { page, linkedFrom, revisions: await store.revisions(who.scope, slug) });
      }
      if (method === "PUT") {
        const ifVersion = draft.ifVersion;
        if (ifVersion !== null && typeof ifVersion !== "number")
          return sendJson(res, 400, {
            error: "bad_request",
            message: "ifVersion (a number, or null to create) required",
          });
        return sendJson(res, 200, { page: await store.write(who.scope, slug, draft, { ...writer, ifVersion }) });
      }
      const ifVersion = url.searchParams.get("ifVersion");
      await store.forget(who.scope, slug, { ...writer, ...(ifVersion ? { ifVersion: Number(ifVersion) } : {}) });
      res.writeHead(204).end();
    } catch (e) {
      if (e instanceof PageChanged)
        return sendJson(res, 409, {
          error: e.current && method === "PUT" && draft.ifVersion === null ? "exists" : "changed",
          message: e.message,
          ...(e.current ? { current: e.current } : {}),
        });
      if (e instanceof PageForgotten)
        return sendJson(res, 409, { error: "forgotten", message: e.message, forgotten: e.forgotten });
      if (e instanceof PageInvalid) return sendJson(res, 400, { error: "bad_request", message: e.message });
      throw e;
    }
  };
}

const selfPages = pagesRoute(selfAccess);
const adminPages = pagesRoute(adminAccess);

export const memoryPagesRoutes: Route<ApiCtx>[] = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/memory/pages", browser: true, auth: "source", handle: selfPages },
    { method: "GET", path: "/v1/memory/pages/:slug", browser: true, auth: "source", handle: selfPages },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/memory/pages", browser: true, auth: "source", handle: selfPages },
    { method: "PUT", path: "/v1/memory/pages/:slug", browser: true, auth: "source", handle: selfPages },
    { method: "DELETE", path: "/v1/memory/pages/:slug", browser: true, auth: "source", handle: selfPages },
  ]),
  {
    method: "GET",
    path: "/v1/admin/memory/pages",
    auth: "either",
    admin: { privateRead: "always", owner: true },
    handle: adminPages,
  },
  {
    method: "GET",
    path: "/v1/admin/memory/pages/:slug",
    auth: "either",
    admin: { privateRead: "always", owner: true },
    handle: adminPages,
  },
  { method: "POST", path: "/v1/admin/memory/pages", auth: "either", admin: { owner: true }, handle: adminPages },
  { method: "PUT", path: "/v1/admin/memory/pages/:slug", auth: "either", admin: { owner: true }, handle: adminPages },
  {
    method: "DELETE",
    path: "/v1/admin/memory/pages/:slug",
    auth: "either",
    admin: { owner: true },
    handle: adminPages,
  },
];
