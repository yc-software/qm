import { randomUUID } from "node:crypto";
import { personalScope } from "../../types.ts";
import { sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { isObj } from "./shared.ts";

export interface ChatPlatformRequest {
  principalId: string;
  platform: string;
  at: number;
}

async function record(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, actor } = ctx;
  if (!actor) return sendJson(res, 401, { error: "unauthorized" });
  if (!(await deps.featureFlags.enabled("welcome_rework", personalScope(actor.p))))
    return sendJson(res, 403, { error: "feature_disabled" });
  const platform = isObj(body) && typeof body.platform === "string" ? body.platform.trim() : "";
  if (!platform) return sendJson(res, 400, { error: "bad_request" });
  await deps.chatPlatformRequests.put(randomUUID(), { principalId: actor.p, platform, at: Date.now() });
  return sendJson(res, 201, { saved: true });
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
