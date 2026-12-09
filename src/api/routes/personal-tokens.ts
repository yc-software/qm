import { hasPersonalToken } from "../../auth/personal-access-token.ts";
import { sendJson } from "../http.ts";
import { audit, isObj } from "./shared.ts";
import { type ApiCtx, type Route, tenantOf, usesBrowserSession } from "./route.ts";
import { personalScope } from "../../types.ts";

async function manage(ctx: ApiCtx) {
  const { actor, deps, res, req, method, body } = ctx;
  if (!actor || actor.imp || !deps.portalSession || !deps.personalTokens)
    return sendJson(res, 403, { error: "forbidden" });
  const t = tenantOf(ctx);
  const user = actor.p;
  res.setHeader("cache-control", "no-store");
  if (method === "GET") return sendJson(res, 200, { tokens: await deps.personalTokens.list(t, user) });
  if (method === "DELETE") {
    const id = ctx.params.id!;
    if (!(await deps.personalTokens.revoke(t, user, id))) return sendJson(res, 404, { error: "not_found" });
    audit(ctx, { principalId: user, action: "personal_token.revoke", resource: id, scopeLabel: personalScope(user) });
    return sendJson(res, 200, { ok: true });
  }
  if (hasPersonalToken(req) || !usesBrowserSession(req, { browser: "self" }))
    return sendJson(res, 403, { error: "interactive_sign_in_required" });
  const name = isObj(body) && typeof body.name === "string" ? body.name.trim() : "";
  const expiresAt = new Date(isObj(body) && typeof body.expiresAt === "string" ? body.expiresAt : NaN);
  if (!name || !(expiresAt.getTime() > Date.now()))
    return sendJson(res, 400, { error: "name_and_future_expiry_required" });
  const issued = await deps.personalTokens.create(t, user, name, expiresAt, deps.portalSession.secret);
  audit(ctx, {
    principalId: user,
    action: "personal_token.create",
    resource: issued.id,
    scopeLabel: personalScope(user),
  });
  return sendJson(res, 201, issued);
}

export const personalTokenRoutes: readonly Route[] = [
  { method: "GET", path: "/v1/personal-tokens", browser: "self", actor: "person", auth: "source", handle: manage },
  { method: "POST", path: "/v1/personal-tokens", browser: "self", actor: "person", auth: "source", handle: manage },
  {
    method: "DELETE",
    path: "/v1/personal-tokens/:id",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: manage,
  },
];
