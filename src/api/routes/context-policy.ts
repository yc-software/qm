import { parseScopeId } from "../../types.ts";
import { parseTriggerBots, policyView, type ChannelPolicy } from "../../surface-cache/channel-policy-store.ts";
import { sendJson } from "../http.ts";
import { audit, isObj } from "./shared.ts";
import { type ApiCtx, type Route } from "./route.ts";

const MAX_ORDERS_CHARS = 20_000;

export function channelContainer(scope: string): string | undefined {
  const { kind, ref } = parseScopeId(scope);
  return ref && (kind === "channel" || kind === "group") ? ref : undefined;
}

async function memberScope(ctx: ApiCtx, principalId: string, scope: string): Promise<boolean> {
  const contexts = await ctx.app.listContexts(principalId);
  return contexts.some((c) => c.scopeId === scope);
}

export async function getContextPolicy(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const principalId = (url.searchParams.get("principalId") ?? "").trim();
  const scope = (ctx.params.scope ?? "").trim();
  if (!principalId || !scope)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and scope required" });
  const container = channelContainer(scope);
  if (!container)
    return sendJson(res, 400, {
      error: "bad_request",
      message: "ambient policy applies to channel and group scopes only",
    });
  if (!(await memberScope(ctx, principalId, scope))) return sendJson(res, 403, { error: "forbidden" });
  const [p, seen] = await Promise.all([deps.channelPolicy.get(container), deps.surfaceCache.bots(container)]);
  return sendJson(res, 200, { policy: policyView(p, seen) });
}

export async function setContextPolicy(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const b = isObj(body) ? body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId.trim() : "";
  const scope = (ctx.params.scope ?? "").trim();
  if (!principalId || !scope)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and scope required" });
  const container = channelContainer(scope);
  if (!container)
    return sendJson(res, 400, {
      error: "bad_request",
      message: "ambient policy applies to channel and group scopes only",
    });
  if (!(await memberScope(ctx, principalId, scope))) return sendJson(res, 403, { error: "forbidden" });
  const written = await writeAmbientPolicy(ctx, scope, container, principalId);
  if ("error" in written) return sendJson(res, written.status, { error: written.code, message: written.error });
  return sendJson(res, 200, { policy: policyView(written.policy, await deps.surfaceCache.bots(container)) });
}

export async function writeAmbientPolicy(
  ctx: ApiCtx,
  scope: string,
  container: string,
  setBy: string,
): Promise<{ policy: ChannelPolicy } | { error: string; code: string; status: number }> {
  const b = isObj(ctx.body) ? ctx.body : {};
  const invalid = (error: string) => ({ error, code: "bad_request", status: 400 });
  if (typeof b.orders !== "string") return invalid("orders (string) required");
  if (b.orders.length > MAX_ORDERS_CHARS)
    return invalid(
      `standing order is capped at ${MAX_ORDERS_CHARS} characters — it is rendered into every ambient judgment`,
    );
  const parsed = parseTriggerBots(b.bots ?? {});
  if ("error" in parsed) return invalid(parsed.error);
  const ambientEnabled = b.ambientEnabled;
  if (ambientEnabled !== undefined && ambientEnabled !== null && typeof ambientEnabled !== "boolean")
    return invalid("ambientEnabled must be a boolean or null (null = default rule)");
  const current = await ctx.deps.channelPolicy.get(container);
  if (typeof b.baseUpdatedAt === "number" && (current?.updatedAt ?? 0) !== b.baseUpdatedAt)
    return {
      error: "this channel's policy changed since you loaded it — reload and re-apply your edit",
      code: "conflict",
      status: 409,
    };
  const policy = await ctx.deps.channelPolicy.set(container, b.orders, { setBy, bots: parsed.bots, ambientEnabled });
  audit(ctx, { principalId: setBy, action: "surface.policy.set", resource: container, scopeLabel: scope });
  return { policy };
}

export const contextPolicyRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/contexts/:scope/ambient-policy",
    browser: true,
    actor: "query.principalId",
    auth: "source",
    handle: getContextPolicy,
  },
  {
    method: "PUT",
    path: "/v1/contexts/:scope/ambient-policy",
    browser: true,
    actor: "body.principalId",
    auth: "source",
    handle: setContextPolicy,
  },
];
