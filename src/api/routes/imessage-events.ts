import { PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import type { BaseCtx, Route } from "./route.ts";

async function imessageEvents(ctx: BaseCtx): Promise<void> {
  const { req, res, deps, url } = ctx;
  if (!deps.imessageEvents) {
    req.resume();
    return sendJson(res, 404, { error: "not_found" });
  }
  let rawBody: string;
  try {
    rawBody = await readRawBody(req);
  } catch (e) {
    if (e instanceof PayloadTooLargeError) return sendJson(res, 413, { error: "payload_too_large" });
    throw e;
  }
  const out = await deps.imessageEvents({ headers: req.headers, url, rawBody });
  return sendJson(res, out.status, out.body);
}

export const imessageEventRawRoutes: ReadonlyArray<Route<BaseCtx>> = [
  { method: "POST", path: "/v1/surfaces/imessage/events", auth: "public", tenant: "none", handle: imessageEvents },
];
