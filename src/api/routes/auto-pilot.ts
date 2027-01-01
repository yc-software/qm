import { AUTO_PILOT_REVIEW_AUD } from "../../auth/capability-token.ts";
import { autoPilotMode, fullAutonomyKey } from "../../auto-pilot/full-autonomy.ts";
import { cleared } from "../../auto-pilot/review.ts";
import { personalScope } from "../../types.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { audit } from "./shared.ts";

async function reviewStatus(ctx: ApiCtx): Promise<void> {
  const { res, deps, capability, params } = ctx;
  if (!capability) return sendJson(res, 401, { error: "unauthorized", message: "agent capability token required" });
  if (!deps.autoPilotReviews)
    return sendJson(res, 404, { error: "not_supported", message: "auto-pilot reviews are not kept here" });
  const id = params.id!;
  const record = await deps.autoPilotReviews.get(id);
  if (!record) return sendJson(res, 404, { id, reviewed: false });
  if (record.subject.kind === "commit") res.setHeader("x-auto-pilot-from", record.subject.from ?? "whole-tree");
  return sendJson(res, cleared(record) ? 200 : 409, { id, reviewed: cleared(record), verdict: record.verdict });
}

async function fullAutonomySwitch(ctx: ApiCtx): Promise<void> {
  const { res, deps, actor, method, body } = ctx;
  if (actor!.imp) return refuseImpersonated(res);
  const principalId = actor!.p;
  const mode = await autoPilotMode(deps, principalId);
  if (method === "GET") return sendJson(res, 200, { on: mode === "full" });
  if (mode === "off")
    return sendJson(res, 403, { error: "auto_pilot_required", message: "Full autonomy needs access to Auto-pilot." });
  const on = (body as { on?: unknown } | null)?.on;
  if (typeof on !== "boolean") return sendJson(res, 400, { error: "bad_request", message: "on takes true or false" });
  await deps.uiState.put(fullAutonomyKey(principalId), { value: on, updatedAt: Date.now() });
  audit(ctx, {
    principalId,
    action: `auto_pilot.full_autonomy_${on ? "on" : "off"}`,
    resource: "full_autonomy",
    scopeLabel: personalScope(principalId),
  });
  return sendJson(res, 200, { on });
}

const switchRoute = {
  path: "/v1/web/full-autonomy",
  browser: true,
  actor: "person",
  auth: "source",
  handle: fullAutonomySwitch,
} as const;

export const autoPilotRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/auto-pilot/reviews/:id", auth: { aud: AUTO_PILOT_REVIEW_AUD }, handle: reviewStatus },
  { method: "GET", ...switchRoute },
  { method: "PUT", ...switchRoute },
];
