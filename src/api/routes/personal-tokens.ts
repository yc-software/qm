import { sendJson } from "../http.ts";
import { audit, isObj } from "./shared.ts";
import { type ApiCtx, type Route, tenantOf } from "./route.ts";
import { personalScope } from "../../types.ts";

async function manage(ctx: ApiCtx): Promise<void> {
  const { deps, res, method, body } = ctx;
  const user = ctx.actor?.p;
  if (!user || !deps.portalSession) return sendJson(res, 401, { error: "unauthorized" });
  const tenant = tenantOf(ctx);
  const record = (action: string, resource: string) =>
    audit(ctx, { principalId: user, action, resource, scopeLabel: personalScope(user) });
  res.setHeader("cache-control", "no-store");
  if (method === "GET") return sendJson(res, 200, { tokens: await deps.personalTokens.list(tenant, user) });
  if (method === "DELETE") {
    const id = ctx.params.id!;
    if (!(await deps.personalTokens.revoke(tenant, user, id))) return sendJson(res, 404, { error: "not_found" });
    record("personal_token.revoke", id);
    return sendJson(res, 200, { ok: true });
  }
  const { name, expiresAt } = isObj(body) ? body : {};
  const expiry = new Date(typeof expiresAt === "string" ? expiresAt : NaN);
  if (typeof name !== "string" || !name.trim() || !(expiry.getTime() > Date.now()))
    return sendJson(res, 400, { error: "bad_request", message: "a name and a future expiry are required" });
  const issued = await deps.personalTokens.create(tenant, user, name.trim(), expiry, deps.portalSession.secret);
  record("personal_token.create", issued.id);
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
