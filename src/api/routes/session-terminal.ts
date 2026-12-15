import { terminalSize } from "../app-terminal.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { withInternalAudience, type ApiCtx, type Route } from "./route.ts";

const NOT_FOUND = { error: "not_found", message: "No terminal for this conversation's computer here." };

function terminalRoute(
  handle: (ctx: ApiCtx, viewer: string, sessionId: string) => Promise<void>,
): Route<ApiCtx>["handle"] {
  return async (ctx) => {
    const viewer = ctx.actor?.p;
    if (!viewer) return sendJson(ctx.res, 401, { error: "unauthorized" });
    if (ctx.actor?.imp) return refuseImpersonated(ctx.res);
    return handle(ctx, viewer, ctx.params.id!);
  };
}

function answer(ctx: ApiCtx, result: unknown, body: unknown = result): void {
  ctx.res.setHeader("cache-control", "private, no-store");
  if (result === null) sendJson(ctx.res, 404, NOT_FOUND);
  else sendJson(ctx.res, 200, body);
}

export const sessionTerminalRoutes: ReadonlyArray<Route<ApiCtx>> = withInternalAudience([
  {
    method: "POST",
    path: "/v1/sessions/:id/terminal",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: terminalRoute(async (ctx, viewer, id) => {
      const size = terminalSize(ctx.body);
      if (!size) return sendJson(ctx.res, 400, { error: "bad_request", message: "cols and rows are required" });
      answer(ctx, await ctx.app.openSessionTerminal(id, viewer, size));
    }),
  },
  {
    method: "GET",
    path: "/v1/sessions/:id/terminal/:pid",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: terminalRoute(async (ctx, viewer, id) => {
      const sinceCursor = Math.max(0, Number(ctx.url.searchParams.get("sinceCursor") ?? "0") || 0);
      answer(ctx, await ctx.app.readSessionTerminal(id, ctx.params.pid!, viewer, sinceCursor));
    }),
  },
  {
    method: "POST",
    path: "/v1/sessions/:id/terminal/:pid/input",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: terminalRoute(async (ctx, viewer, id) => {
      const data = (ctx.body as { data?: unknown } | null)?.data;
      if (typeof data !== "string" || !data)
        return sendJson(ctx.res, 400, { error: "bad_request", message: "data is required" });
      answer(ctx, await ctx.app.writeSessionTerminal(id, ctx.params.pid!, viewer, data), { ok: true });
    }),
  },
  {
    method: "POST",
    path: "/v1/sessions/:id/terminal/:pid/size",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: terminalRoute(async (ctx, viewer, id) => {
      const size = terminalSize(ctx.body);
      if (!size) return sendJson(ctx.res, 400, { error: "bad_request", message: "cols and rows are required" });
      answer(ctx, await ctx.app.resizeSessionTerminal(id, ctx.params.pid!, viewer, size), { ok: true });
    }),
  },
  {
    method: "DELETE",
    path: "/v1/sessions/:id/terminal/:pid",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: terminalRoute(async (ctx, viewer, id) => {
      answer(ctx, await ctx.app.closeSessionTerminal(id, ctx.params.pid!, viewer), { ok: true });
    }),
  },
]);
