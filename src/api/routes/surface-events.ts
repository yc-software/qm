import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../../surfaces/generic-chat/protocol.ts";
import { headerValue, PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import type { BaseCtx, Route } from "./route.ts";

type EventHandler = (rawBody: string) => Promise<{ status: number; body: Record<string, unknown> }>;

async function relayEvent(ctx: BaseCtx, handle: EventHandler | undefined): Promise<void> {
  const { req, res } = ctx;
  if (!handle) {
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
  const out = await handle(rawBody);
  return sendJson(res, out.status, out.body);
}

export const surfaceEventRawRoutes: ReadonlyArray<Route<BaseCtx>> = [
  {
    method: "POST",
    path: "/v1/surfaces/generic-chat/events",
    auth: "public",
    tenant: "none",
    handle: (ctx) => {
      const events = ctx.deps.genericChatEvents;
      return relayEvent(
        ctx,
        events &&
          ((rawBody) =>
            events(headerValue(ctx.req, TIMESTAMP_HEADER), headerValue(ctx.req, SIGNATURE_HEADER), rawBody)),
      );
    },
  },
  {
    method: "POST",
    path: "/v1/surfaces/imessage/events",
    auth: "public",
    tenant: "none",
    handle: (ctx) => {
      const events = ctx.deps.imessageEvents;
      return relayEvent(ctx, events && ((rawBody) => events({ headers: ctx.req.headers, url: ctx.url, rawBody })));
    },
  },
];
