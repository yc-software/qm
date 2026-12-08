import { AUTO_PILOT_REVIEW_AUD } from "../../auth/capability-token.ts";
import { cleared } from "../../auto-pilot/review.ts";
import { sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";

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

export const autoPilotRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/auto-pilot/reviews/:id", auth: { aud: AUTO_PILOT_REVIEW_AUD }, handle: reviewStatus },
];
