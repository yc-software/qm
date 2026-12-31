import { request } from "node:http";
import { sendJson } from "../http.ts";
import { relayStream } from "../../../plugins/chassis/src/http.ts";
import { proxyHeaders } from "../../util/http-proxy.ts";
import { tenantOf, type BaseCtx, type Route } from "./route.ts";
import { slackWorkspaceSource } from "../../slack/web-client.ts";

function receiverPort(port: number | undefined): number | null {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

async function proxySlackEvents(ctx: BaseCtx): Promise<void> {
  const port = receiverPort(ctx.deps.slackEventsPort);
  if (!port) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const headers = { ...proxyHeaders(ctx.req.headers), host: `127.0.0.1:${port}` };
    const upstream = request(
      {
        host: "127.0.0.1",
        port,
        method: ctx.method,
        path: ctx.req.url ?? "/slack/events",
        headers,
      },
      (upstreamRes) => {
        ctx.res.writeHead(upstreamRes.statusCode ?? 502, proxyHeaders(upstreamRes.headers));
        upstreamRes.once("close", finish);
        relayStream(upstreamRes, ctx.res);
      },
    );
    upstream.once("error", () => {
      if (!ctx.res.headersSent) sendJson(ctx.res, 503, { error: "slack_events_unavailable" });
      else ctx.res.destroy();
      finish();
    });
    ctx.req.once("aborted", () => {
      upstream.destroy();
      finish();
    });
    relayStream(ctx.req, upstream);
  });
}

async function handleSlackAppEvents(ctx: BaseCtx): Promise<void> {
  const target = ctx.params.target?.trim();
  if (!target) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return;
  }
  await ctx.deps.slackInstallation.handleHttpEvent(
    target,
    ctx.req,
    ctx.res,
    slackWorkspaceSource(ctx.deps, tenantOf(ctx)),
  );
}

export const slackEventRawRoutes: ReadonlyArray<Route<BaseCtx>> = [
  { method: "POST", path: "/slack/events", auth: "public", handle: proxySlackEvents },
  {
    method: "POST",
    path: "/slack/events/app/:target",
    auth: "public",
    tenant: { by: "slack_app", key: (params) => params.target },
    handle: handleSlackAppEvents,
  },
];
