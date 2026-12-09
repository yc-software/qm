import { scopeOwnerFilter } from "../../../types.ts";
import { sendJson } from "../../http.ts";
import { audit, requireScopedAdmin } from "../shared.ts";
import type { ApiCtx } from "../route.ts";
import { namer, personNamer } from "./common.ts";

async function cronRows(ctx: ApiCtx, scope: string, id?: string) {
  const everyone = id === undefined && scopeOwnerFilter(scope).owner === undefined;
  const [crons, nameOf] = await Promise.all([
    ctx.app.scopedCrons(scope, id),
    everyone ? personNamer(ctx.app, ctx.deps) : undefined,
  ]);
  if (!crons.length) return [];
  const creators = nameOf ? [] : [...new Set(crons.flatMap((c) => (c.createdBy ? [c.createdBy] : [])))];
  const named = namer(nameOf ?? (await personNamer(ctx.app, ctx.deps, creators)));
  return crons.map((c) => ({
    id: c.id,
    ownerScopeId: c.ownerScopeId,
    title: c.title,
    action: c.action,
    message: c.message,
    owner: c.owner,
    createdBy: c.createdBy,
    createdByName: named(c.createdBy),
    enabled: c.enabled,
    archived: c.archived,
    schedule: c.schedule,
    runtime: c.runtime,
    loopId: c.loopId,
    destination: c.destination,
    createdAt: c.createdAt,
    lastFiredAt: c.lastFiredAt,
  }));
}

export async function listAdminCrons(ctx: ApiCtx): Promise<void> {
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  audit(ctx, { principalId: authz.actor.id, action: "crons.read", resource: "crons", scopeLabel: authz.scope });
  return sendJson(ctx.res, 200, { scopeId: authz.scope, crons: await cronRows(ctx, authz.scope) });
}

export async function getAdminCron(ctx: ApiCtx): Promise<void> {
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const [cron] = await cronRows(ctx, authz.scope, ctx.params.id!);
  if (!cron) return sendJson(ctx.res, 404, { error: "not_found", message: `Cron ${ctx.params.id} not found.` });
  audit(ctx, { principalId: authz.actor.id, action: "crons.read", resource: cron.id, scopeLabel: cron.ownerScopeId });
  return sendJson(ctx.res, 200, { cron });
}
