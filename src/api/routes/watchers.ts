import { z } from "zod";
import { INBOX_PUSH } from "../../../plugins/chassis/src/inbox-push.ts";
import { canManageWatchers } from "../../auth/self-read-audience.ts";
import { gmailNotification, verifyGmailPush } from "../../connectors/gmail-push.ts";
import { feedAvailable, mailboxRoute, watchRoute, watchSource } from "../../connectors/watch-sources.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { workspaceTeamId } from "./slack-native.ts";

const setup = z.strictObject({ source: watchSource, instruction: z.string().trim().min(1).nullable() });

async function manage(ctx: ApiCtx) {
  const { capability, res } = ctx;
  const { watchers, gmailPubSub } = ctx.deps;
  if (!capability || !canManageWatchers(capability)) return sendJson(res, 403, { error: "private_connections" });
  const owner = capability.actorId;
  try {
    if (ctx.method === "GET") {
      if (ctx.url.searchParams.get("accounts") === "slack")
        return sendJson(res, 200, { teamId: (await workspaceTeamId(ctx)) ?? null });
      return sendJson(res, 200, {
        gmail: { configured: Boolean(gmailPubSub), topic: gmailPubSub?.topic },
        watches: await watchers.list(owner),
      });
    }
    const parsed = setup.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "bad_request" });
    const { source, instruction } = parsed.data;
    let action = instruction ? "Watch" : "Disable";
    if (instruction && source.kind === "gmail") {
      if (!feedAvailable(gmailPubSub, source.topic)) return sendJson(res, 409, { error: "gmail_push_unavailable" });
      if (source.topic) action = "Allow registration and renewal (may replace an existing feed) for";
    }
    if (instruction && source.kind === "slack" && source.teamId !== (await workspaceTeamId(ctx)))
      return sendJson(res, 409, { error: "wrong_workspace" });
    if (!(await actionApproved(ctx, { summary: `${action} ${watchRoute(source)}` }))) return;
    const watch = await watchers.save(tenantOf(ctx), owner, parsed.data);
    return watch ? sendJson(res, 201, { watch }) : sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    reportFailure("Watch setup", error);
    return sendJson(res, 400, { error: "watch_setup_failed", message: errMessage(error) });
  }
}

export const watcherRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/watchers", auth: "either", handle: manage },
  { method: "POST", path: "/v1/watchers", auth: "either", handle: manage },
];

export const gmailPushRoute: Route<BaseCtx> = {
  ...INBOX_PUSH,
  auth: "public",
  tenant: "none",
  async handle({ deps, req, res }) {
    const config = deps.gmailPubSub;
    if (!config || !(await verifyGmailPush(req.headers.authorization, config)))
      return sendJson(res, 401, { error: "unauthorized" });
    let event;
    try {
      event = gmailNotification(await readRawBody(req));
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return sendJson(res, 413, { error: "payload_too_large" });
      reportFailure("Invalid Gmail notification", error);
      return sendJson(res, 400, { error: "invalid_notification" });
    }
    await deps.watchers.notify(mailboxRoute(event.email));
    sendJson(res, 202, { ok: true });
  },
};
