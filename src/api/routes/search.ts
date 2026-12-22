import { hydrateCapabilityMembers } from "../../auth/capability-token.ts";
import { parseScopeId } from "../../types.ts";
import { sendJson } from "../http.ts";
import { isObj } from "./shared.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { isOwnScopeBotWork } from "../../resolution/context-filter.ts";
import { searchFailure } from "../../search/core-search.ts";
async function search(ctx: ApiCtx): Promise<void> {
  if (!ctx.capability)
    return sendJson(ctx.res, 401, { error: "capability_required", message: "agent capability token required" });
  const body = isObj(ctx.body) ? ctx.body : {};
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return sendJson(ctx.res, 400, { error: "bad_request", message: "query required" });
  const capability = await hydrateCapabilityMembers(ctx.capability, ctx.deps.runs);
  const { kind } = parseScopeId(capability.scopeId);
  if ((kind === "channel" || kind === "group") && !capability.members?.length)
    return sendJson(ctx.res, 409, {
      error: "principal_set_unavailable",
      message: "search requires the complete principal set for a shared conversation",
    });
  const { internalRoom, members: principals } = await ctx.app.roomAudience(capability);
  if (!internalRoom || !principals.length)
    return sendJson(ctx.res, 403, {
      error: "internal_audience_required",
      message: "search requires an all-internal conversation",
    });
  const result = await ctx.app.search({
    query,
    principals,
    capability,
    limit: typeof body.limit === "number" ? body.limit : undefined,
    botActor: capability.botActor,
    ownScopeBotWork: isOwnScopeBotWork(capability),
  });
  ctx.deps.auditLog.record(tenantOf(ctx), {
    at: Date.now(),
    principalId: ctx.capability.actorId,
    action: "search.query",
    resource: "core-search",
    scopeLabel: ctx.capability.scopeId,
    detail: JSON.stringify({
      principals: principals.map((p) => p.id).sort(),
      hitCount: result.hits.length,
      backends: [...new Set(result.hits.map((h) => h.backend))].sort(),
      failedBackends: result.failedBackends,
    }),
  });
  const failure = searchFailure(result.failedBackends);
  if (failure) return sendJson(ctx.res, 502, { error: "search_backend_failed", message: failure, ...result });
  return sendJson(ctx.res, 200, result);
}
export const searchRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: "/v1/search", auth: "either", allowedInStrict: true, internalAudience: true, handle: search },
];
