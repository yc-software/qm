import { cleared, mergeable, type ReviewRecord } from "../../auto-pilot/review.ts";
import { sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";

function reviewRoute(passes: (record: ReviewRecord) => boolean) {
  return async (ctx: ApiCtx): Promise<void> => {
    const { res, deps, capability, params } = ctx;
    if (!capability) return sendJson(res, 401, { error: "unauthorized", message: "agent capability token required" });
    if (!deps.autoPilotReviews)
      return sendJson(res, 404, { error: "not_supported", message: "auto-pilot reviews are not kept here" });
    const id = params.id!;
    const record = await deps.autoPilotReviews.get(id);
    if (!record) return sendJson(res, 404, { id, reviewed: false });
    return sendJson(res, passes(record) ? 200 : 409, { id, verdict: record.verdict, tier: record.tier ?? null });
  };
}

export const autoPilotRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/auto-pilot/reviews/:id", auth: "either", handle: reviewRoute(cleared) },
  { method: "GET", path: "/v1/auto-pilot/reviews/:id/merge", auth: "either", handle: reviewRoute(mergeable) },
];
