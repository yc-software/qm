import { sendJson } from "../../http.ts";
import { bearerToken } from "../../request-tenant.ts";
import { inTenant } from "../../../tenants/claim.ts";
import { bootTenant } from "../../../tenants/boot.ts";
import type { ApiCtx } from "../route.ts";

async function resolveManagedSlackTenant(
  ctx: ApiCtx,
  team: string | undefined,
  named: unknown,
): Promise<{ tenant?: string; relayed: boolean }> {
  const own = await ctx.app.tenantFor("slack_bridge", bearerToken(ctx.req) ?? undefined);
  if (own || !ctx.deps.managedSlack?.relayed(ctx.req)) return { tenant: own ?? bootTenant(), relayed: false };
  if (typeof named === "string") return { tenant: named, relayed: true };
  return { tenant: (await ctx.app.tenantFor("slack_team", team)) ?? bootTenant(), relayed: true };
}

async function managedSlackTenant(ctx: ApiCtx, team: string | undefined, named?: unknown): Promise<string | undefined> {
  const { tenant, relayed } = await resolveManagedSlackTenant(ctx, team, named);
  if (!tenant) console.warn("[slack-installation] no_tenant", JSON.stringify({ teamId: team ?? null, relayed }));
  return tenant;
}

function slackTeam(value: unknown): string | undefined {
  const body = (value as { body?: { team_id?: unknown; team?: { id?: unknown } } } | undefined)?.body;
  const team = body?.team_id ?? body?.team?.id;
  return typeof team === "string" ? team : undefined;
}

export async function managedSlackRequest(ctx: ApiCtx): Promise<void> {
  const slack = ctx.deps.managedSlack;
  if (!slack) return sendJson(ctx.res, 404, { error: "not_configured" });
  const input = ctx.body as { teamId?: unknown; tenant?: unknown } | undefined;
  const teamId = input?.teamId;
  const tenant = await managedSlackTenant(
    ctx,
    typeof teamId === "string" ? teamId : undefined,
    ctx.req.method === "POST" ? input?.tenant : undefined,
  );
  if (!tenant) return sendJson(ctx.res, 401, { error: "unauthorized" });
  if (ctx.req.method === "POST" && typeof teamId === "string") {
    const owner = await ctx.app.tenantFor("slack_team", teamId);
    if (owner && owner !== tenant) return sendJson(ctx.res, 409, { error: "installation_conflict" });
  }
  return inTenant(tenant, () => slack.handle(ctx.req, ctx.res, ctx.body));
}

export async function managedSlackEvent(ctx: ApiCtx): Promise<void> {
  const slack = ctx.deps.managedSlack;
  if (!slack) return sendJson(ctx.res, 404, { error: "not_configured" });
  const teamId = slackTeam(ctx.body);
  const tenant = await managedSlackTenant(ctx, teamId);
  if (!tenant) return sendJson(ctx.res, 401, { error: "unauthorized" });
  const resolvedTenant = await ctx.app.tenantFor("slack_team", teamId);
  if (resolvedTenant !== tenant) {
    console.warn(
      "[slack-installation] installation_mismatch",
      JSON.stringify({ teamId: teamId ?? null, tenant, resolvedTenant: resolvedTenant ?? null }),
    );
    return sendJson(ctx.res, 409, { error: "installation_mismatch" });
  }
  return inTenant(tenant, () => slack.handle(ctx.req, ctx.res, ctx.body));
}
