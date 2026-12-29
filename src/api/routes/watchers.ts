import { z } from "zod";
import type { RuntimeChoice } from "../../agent/agent.ts";
import { canManageWatchers } from "../../auth/self-read-audience.ts";
import { watchAccounts, watchOptions, watchRoute, watchSetup, watchSource } from "../../connectors/watch-sources.ts";
import { isCronRuntime } from "../../cron/runtime.ts";
import { parseScopeId, type Destination, type ScopeId } from "../../types.ts";
import { resolveCapabilityDestination } from "../capability-destination.ts";
import { approvedReplays } from "../contract.ts";
import { audit, requireScopedAdmin } from "./shared.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { sendJson } from "../http.ts";
import { tenantOf, withAdmin, type ApiCtx, type Route } from "./route.ts";

const setup = z.strictObject({
  source: watchSource,
  instruction: z.string().trim().min(1).nullable(),
  runtime: z.custom<RuntimeChoice | null>(isCronRuntime).optional(),
  destinationKey: z.string().min(1).nullable().optional(),
  owner: z.string().min(1).optional(),
});

async function manage(ctx: ApiCtx) {
  const { capability, res } = ctx;
  if (!capability || !canManageWatchers(capability)) return sendJson(res, 403, { error: "private_connections" });
  const { actorId, scopeId } = capability;
  if (ctx.method === "POST") return saveWatch(ctx, actorId, scopeId);
  const group = parseScopeId(scopeId).kind === "group";
  try {
    const accounts = !group && (await watchAccounts(ctx));
    if (accounts) return sendJson(res, 200, accounts);
    const watches = await ctx.deps.watchers.list(tenantOf(ctx), actorId, scopeId);
    return sendJson(res, 200, { ...watchOptions(ctx.deps, group), watches });
  } catch (error) {
    return setupFailed(res, error);
  }
}

function setupFailed(res: ApiCtx["res"], error: unknown) {
  reportFailure("Watch setup", error);
  return sendJson(res, 400, { error: "watch_setup_failed", message: errMessage(error) });
}

async function manageAsAdmin(ctx: ApiCtx) {
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  if (ctx.method === "POST") return saveWatch(ctx, actor.id, scope, true);
  audit(ctx, { principalId: actor.id, action: "watchers.read", resource: "watchers", scopeLabel: scope });
  const watches = await ctx.deps.watchers.listScope(tenantOf(ctx), scope);
  return sendJson(ctx.res, 200, { scopeId: scope, watches });
}

async function saveWatch(ctx: ApiCtx, actor: string, scope: ScopeId, admin = false) {
  const { capability, res } = ctx;
  const { watchers } = ctx.deps;
  const group = parseScopeId(scope).kind === "group";
  try {
    const parsed = setup.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "bad_request" });
    const { source, instruction, runtime, destinationKey, owner = actor } = parsed.data;
    if (owner !== actor && (!admin || instruction !== null))
      return sendJson(res, 403, {
        error: "forbidden",
        message: "Another person's watch can only be paused, and only by an org admin.",
      });
    const delegated = "grantId" in source;
    if (group !== delegated) return sendJson(res, 403, { error: "wrong_watch_scope" });
    let destination: Destination | null | undefined;
    let defaultDestination: Destination | undefined;
    if (destinationKey === null) {
      destination = null;
    } else if (destinationKey !== undefined) {
      const resolved = capability && resolveCapabilityDestination(capability, destinationKey);
      if (!resolved?.ok || !resolved.destination) {
        return sendJson(res, 400, {
          error: "unknown_destination",
          message: "destinationKey is not one of the destinations available for this conversation",
        });
      }
      destination = resolved.destination;
    } else if (capability) {
      const resolved = resolveCapabilityDestination(capability, undefined);
      defaultDestination = resolved.ok ? resolved.destination : undefined;
    }
    const { error, registration } = await watchSetup(ctx, source, instruction !== null);
    if (instruction && error) return sendJson(res, 409, { error });
    const watch = await watchers.save(
      tenantOf(ctx),
      owner,
      { source, instruction, runtime, destination, defaultDestination },
      scope,
      async (replace, editing) => {
        if (
          !admin &&
          !group &&
          !replace &&
          (editing || !registration) &&
          !approvedReplays.has(ctx.req) &&
          (await ctx.deps.featureFlags.enabled("watch_without_approval", scope))
        )
          return true;
        let action = "Watch";
        if (!instruction) action = registration?.pause ?? "Pause";
        else if (editing) action = "Update watch settings for";
        else if (registration) action = registration.start;
        else if (replace) action = "Switch connection or feed for";
        else if (group) action = "Watch in this group using a standing grant for";
        const where = admin ? ` in ${scope}, owned by ${owner}` : "";
        return actionApproved(ctx, { summary: `${action} ${watchRoute(source)}${where}` });
      },
    );
    if (res.writableEnded) return;
    if (watch)
      audit(ctx, {
        principalId: actor,
        action: instruction ? "watch.save" : "watch.pause",
        resource: watch.id,
        scopeLabel: scope,
      });
    return watch ? sendJson(res, 201, { watch }) : sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    return setupFailed(res, error);
  }
}

export const watcherRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/watchers", auth: "either", handle: manage },
  { method: "POST", path: "/v1/watchers", auth: "either", handle: manage },
  ...withAdmin<ApiCtx>([
    {
      method: "GET",
      path: "/v1/admin/watchers",
      auth: "either",
      admin: { privateRead: "always" },
      handle: manageAsAdmin,
    },
    {
      method: "POST",
      path: "/v1/admin/watchers",
      auth: "either",
      admin: { privateRead: "always" },
      handle: manageAsAdmin,
    },
  ]),
];
