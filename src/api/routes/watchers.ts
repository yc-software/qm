import { z } from "zod";
import { INBOX_PUSH } from "../../../plugins/chassis/src/inbox-push.ts";
import { canManageWatchers } from "../../auth/self-read-audience.ts";
import { gmailNotification, verifyGmailPush } from "../../connectors/gmail-push.ts";
import { mailboxNotice, watchSource } from "../../connectors/watch-sources.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { requirePersonAuthority } from "./shared.ts";
import { workspaceTeamId } from "./slack-native.ts";

const setup = z.strictObject({
  source: watchSource,
  tasks: z.array(z.string().trim().min(1)).min(1),
});

async function manage(ctx: ApiCtx) {
  const { capability, deps, res, params } = ctx;
  if (!requirePersonAuthority(ctx)) return;
  if (!capability || !canManageWatchers(capability)) return sendJson(res, 403, { error: "private_connections" });
  const owner = capability.actorId;
  const tenant = tenantOf(ctx);
  const { watchers, gmailPubSub } = deps;
  try {
    if (ctx.method === "GET") {
      const accounts = ctx.url.searchParams.get("accounts");
      if (accounts === "gmail") return sendJson(res, 200, await deps.gmailAccounts.list(tenant, owner));
      if (accounts === "slack") return sendJson(res, 200, { teamId: (await workspaceTeamId(ctx)) ?? null });
      return sendJson(res, 200, {
        gmail: { configured: Boolean(gmailPubSub), topic: gmailPubSub?.topic },
        watches: await watchers.list(owner),
      });
    }
    if (params.id) {
      const current = await watchers.get(owner, params.id);
      if (!current) return sendJson(res, 404, { error: "not_found" });
      if (
        !(await actionApproved(ctx, {
          summary: `Disable watch for ${current.route}`,
          shownBody: { source: current.source, tasks: current.tasks },
        }))
      )
        return;
      const watch = await watchers.disable(tenant, owner, params.id);
      return watch ? sendJson(res, 200, { watch }) : sendJson(res, 404, { error: "not_found" });
    }
    const parsed = setup.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "bad_request" });
    const { source } = parsed.data;
    if (source.kind === "gmail" && (!gmailPubSub || (source.topic && source.topic !== gmailPubSub.topic)))
      return sendJson(res, 409, { error: "gmail_push_unavailable" });
    if (source.kind === "slack" && source.teamId !== (await workspaceTeamId(ctx)))
      return sendJson(res, 409, { error: "wrong_workspace" });
    const target =
      source.kind === "slack"
        ? `Slack channel ${source.channelId}`
        : `${source.email} (${source.topic ? "register and renew, replacing any existing feed" : "listen to the existing feed"})`;
    if (!(await actionApproved(ctx, { summary: `Set all private watch tasks for ${target}` }))) return;
    return sendJson(res, 201, { watch: await watchers.create(tenant, owner, parsed.data) });
  } catch (error) {
    reportFailure("Watch setup", error);
    return sendJson(res, 400, { error: "watch_setup_failed", message: errMessage(error) });
  }
}

export const watcherRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/watchers", auth: "either", handle: manage },
  { method: "POST", path: "/v1/watchers", auth: "either", handle: manage },
  { method: "POST", path: "/v1/watchers/:id/disable", auth: "either", handle: manage },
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
      return sendJson(res, 400, { error: "invalid_notification" });
    }
    await deps.watchers.notify(mailboxNotice(event));
    sendJson(res, 202, { ok: true });
  },
};
