import { APNS_ENVIRONMENTS, type ApnsEnvironment } from "../../notifications/apns.ts";
import { sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { isObj } from "./shared.ts";

const isApnsToken = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Buffer.from(value, "hex").toString("hex") === value;

const isEnvironment = (value: unknown): value is ApnsEnvironment =>
  APNS_ENVIRONMENTS.some((environment) => environment === value);

const isWorkspace = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === "string" && value.length <= 300);

async function registerDevice(ctx: ApiCtx): Promise<void> {
  const push = ctx.deps.apns;
  if (!push || !ctx.actor) return sendJson(ctx.res, 404, { error: "not_found" });
  if (ctx.actor.imp)
    return sendJson(ctx.res, 403, {
      error: "forbidden",
      message: "push notifications can't be turned on while impersonating",
    });
  const body = isObj(ctx.body) ? ctx.body : {};
  const { token, topic, environment, workspace } = body;
  if (
    !isApnsToken(token) ||
    typeof topic !== "string" ||
    !topic.trim() ||
    !isEnvironment(environment) ||
    !isWorkspace(workspace)
  )
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: `pass the APNs device token as lowercase hex, the app's bundle ID as topic, environment ${APNS_ENVIRONMENTS.join(" or ")}, and optionally the address the app uses for this workspace, up to 300 characters`,
    });
  await push.register(ctx.actor.p, { token, topic: topic.trim(), environment, workspace });
  sendJson(ctx.res, 200, { ok: true });
}

async function unregisterDevice(ctx: ApiCtx): Promise<void> {
  const push = ctx.deps.apns;
  if (!push || !ctx.actor) return sendJson(ctx.res, 404, { error: "not_found" });
  const token = ctx.url.searchParams.get("token");
  if (!isApnsToken(token))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "pass the APNs device token as lowercase hex" });
  await push.unregister(ctx.actor.p, token);
  sendJson(ctx.res, 200, { ok: true });
}

async function markWebActive(ctx: ApiCtx): Promise<void> {
  const push = ctx.deps.apns;
  if (push && ctx.actor && !ctx.actor.imp) await push.markWebActive(ctx.actor.p);
  sendJson(ctx.res, 200, { ok: true });
}

export const pushDeviceRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "PUT",
    path: "/v1/web/push/device",
    browser: true,
    actor: "person",
    auth: "source",
    handle: registerDevice,
  },
  {
    method: "DELETE",
    path: "/v1/web/push/device",
    browser: true,
    actor: "person",
    auth: "source",
    handle: unregisterDevice,
  },
  {
    method: "POST",
    path: "/v1/web/push/active",
    browser: true,
    actor: "person",
    auth: "source",
    handle: markWebActive,
  },
];
