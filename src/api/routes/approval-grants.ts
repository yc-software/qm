import { rosterIds, samePerson } from "../../directory/person.ts";
import { personalScope } from "../../types.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { audit } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

async function listApprovalGrants(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const user = ctx.actor?.p;
  if (!user) return sendJson(res, 401, { error: "unauthorized" });
  const mine = (
    await deps.approvalGrants.selectEntries({ where: { field: "actorId", anyOfFold: rosterIds(user) } })
  ).filter(([, grant]) => samePerson(grant.actorId, user));
  const sessionIds = [...new Set(mine.flatMap(([, grant]) => (grant.sessionId ? [grant.sessionId] : [])))];
  const sessions = sessionIds.length ? await deps.sessions.getMany({ ids: sessionIds, threadRefs: [] }) : [];
  const titles = new Map(sessions.map((session) => [session.id, session.title ?? null]));
  return sendJson(res, 200, {
    grants: mine
      .filter(([, grant]) => !grant.sessionId || titles.has(grant.sessionId))
      .map(([id, grant]) => ({
        id,
        covers: grant.command,
        scope: grant.scope,
        createdAt: grant.createdAt,
        ...(grant.sessionId ? { sessionId: grant.sessionId, sessionTitle: titles.get(grant.sessionId) } : {}),
      })),
  });
}

async function revokeApprovalGrant(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const user = ctx.actor?.p;
  if (!user) return sendJson(res, 401, { error: "unauthorized" });
  if (ctx.actor?.imp) return refuseImpersonated(res);
  const id = ctx.params.id!;
  const grant = await deps.approvalGrants.get(id);
  if (!grant || !(await deps.approvalGrants.deleteIf(id, (stored) => samePerson(stored.actorId, user))))
    return sendJson(res, 404, { error: "not_found" });
  audit(ctx, {
    principalId: user,
    action: "command_approval.revoke",
    resource: grant.command,
    scopeLabel: personalScope(user),
    status: "ok",
    detail: JSON.stringify({ scope: grant.scope, ...(grant.sessionId ? { sessionId: grant.sessionId } : {}) }),
  });
  return sendJson(res, 200, { ok: true });
}

export const approvalGrantRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/web/approval-grants",
    browser: true,
    actor: "person",
    auth: "source",
    handle: listApprovalGrants,
  },
  {
    method: "DELETE",
    path: "/v1/web/approval-grants/:id",
    browser: true,
    actor: "person",
    auth: "source",
    handle: revokeApprovalGrant,
  },
];
