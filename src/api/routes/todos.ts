import { sendJson } from "../http.ts";
import { forInboxLoopsPeople } from "./loops.ts";
import { withInternalAudience, type ApiCtx, type Route } from "./route.ts";
import { isObj } from "./shared.ts";

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export const todoRoutes: ReadonlyArray<Route<ApiCtx>> = withInternalAudience(
  forInboxLoopsPeople([
    {
      method: "GET",
      path: "/v1/todos",
      actor: "person",
      auth: "source",
      handle: async (ctx) => {
        const person = ctx.actor?.p;
        if (!person) return sendJson(ctx.res, 401, { error: "unauthorized" });
        if (!ctx.deps.todos) return sendJson(ctx.res, 404, { error: "not_found" });
        const timezone = ctx.url.searchParams.get("timezone") ?? "UTC";
        if (timezone.length > 100 || !validTimezone(timezone)) return sendJson(ctx.res, 400, { error: "bad_request" });
        const { todos } = ctx.deps;
        return sendJson(ctx.res, 200, await (ctx.actor?.imp ? todos.peek(person) : todos.get(person, timezone)));
      },
    },
    {
      method: "POST",
      path: "/v1/todos/:id",
      actor: "person",
      auth: "source",
      handle: async (ctx) => {
        const person = ctx.actor?.p;
        if (!person) return sendJson(ctx.res, 401, { error: "unauthorized" });
        if (!ctx.deps.todos) return sendJson(ctx.res, 404, { error: "not_found" });
        const status = isObj(ctx.body) ? ctx.body.status : undefined;
        if (status !== "done" && status !== "dismissed") return sendJson(ctx.res, 400, { error: "bad_request" });
        if (!(await ctx.deps.todos.close(person, ctx.params.id!, status)))
          return sendJson(ctx.res, 404, { error: "not_found" });
        return sendJson(ctx.res, 200, { id: ctx.params.id, status });
      },
    },
  ]),
);
