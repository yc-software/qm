import { personalScope } from "../../types.ts";
import { sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { audit, isObj } from "./shared.ts";

async function record(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, actor } = ctx;
  if (!actor) return sendJson(res, 401, { error: "unauthorized" });
  const scope = personalScope(actor.p);
  if (!(await deps.featureFlags.enabled("welcome_rework", scope)))
    return sendJson(res, 403, { error: "feature_disabled" });
  const platform = isObj(body) && typeof body.platform === "string" ? body.platform.trim() : "";
  if (!platform) return sendJson(res, 400, { error: "bad_request" });
  audit(ctx, { principalId: actor.p, action: "chat_platform.requested", resource: platform, scopeLabel: scope });
  return sendJson(res, 201, { ok: true });
}

export const chatPlatformRequestRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/web/chat-platform-requests",
    browser: true,
    actor: "person",
    auth: "source",
    handle: record,
  },
];
