import { z } from "zod";
import type { RuntimeChoice } from "../../agent/agent.ts";
import { APP_PUSH, INBOX_PUSH } from "../../../plugins/chassis/src/inbox-push.ts";
import { canManageWatchers } from "../../auth/self-read-audience.ts";
import { gmailNotification, verifyGmailPush } from "../../connectors/gmail-push.ts";
import { mailboxRoute, watchRoute, watchSource } from "../../connectors/watch-sources.ts";
import { appNotification, verifiedAppPush } from "../../connectors/app-push.ts";
import { feedAvailable } from "../../connectors/gmail-watch.ts";
import { isCronRuntime } from "../../cron/runtime.ts";
import { parseScopeId } from "../../types.ts";
import { approvedReplays } from "../contract.ts";
import { audit } from "./shared.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { workspaceTeamId } from "./slack-native.ts";

const setup = z.strictObject({
  source: watchSource,
  instruction: z.string().trim().min(1).nullable(),
  runtime: z.custom<RuntimeChoice | null>(isCronRuntime).optional(),
});

async function manage(ctx: ApiCtx) {
  const { capability, res } = ctx;
  const { watchers, gmailPubSub } = ctx.deps;
  if (!capability || !canManageWatchers(capability)) return sendJson(res, 403, { error: "private_connections" });
  const { actorId: owner, scopeId: scope } = capability;
  const group = parseScopeId(scope).kind === "group";
  try {
    if (ctx.method === "GET") {
      if (!group && ctx.url.searchParams.get("accounts") === "slack")
        return sendJson(res, 200, { teamId: (await workspaceTeamId(ctx)) ?? null });
      return sendJson(res, 200, {
        gmail: {
          configured: Boolean(gmailPubSub),
          topic: group ? undefined : gmailPubSub?.topic,
          ...(!group && ctx.deps.composioWebhookSecret && { webhook: true }),
        },
        watches: await watchers.list(owner, scope),
      });
    }
    const parsed = setup.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "bad_request" });
    const { source, instruction } = parsed.data;
    const delegated = "grantId" in source;
    if (group !== delegated) return sendJson(res, 403, { error: "wrong_watch_scope" });
    const topic = "topic" in source ? source.topic : undefined;
    const webhook = "webhook" in source && source.webhook;
    if (instruction && source.kind === "gmail" && !feedAvailable(ctx.deps, source))
      return sendJson(res, 409, { error: "gmail_push_unavailable" });
    if (instruction && source.kind === "slack" && source.teamId !== (await workspaceTeamId(ctx)))
      return sendJson(res, 409, { error: "wrong_workspace" });
    const watch = await watchers.save(tenantOf(ctx), owner, parsed.data, scope, async (replace, editing) => {
      if (
        !group &&
        (editing || (!topic && !webhook)) &&
        !replace &&
        !approvedReplays.has(ctx.req) &&
        (await ctx.deps.featureFlags.enabled("watch_without_approval", scope))
      )
        return true;
      let action = "Watch";
      if (!instruction) action = webhook ? "Pause local checks only (the app trigger stays active) for" : "Pause";
      else if (editing) action = "Update watch instructions or model for";
      else if (webhook)
        action = "Enable the app’s inbox trigger (may deliver full emails to this server even while paused) for";
      else if (topic) action = "Allow registration and renewal (may replace an existing feed) for";
      else if (replace) action = "Switch connection or feed for";
      else if (group) action = "Watch in this group using a standing grant for";
      return actionApproved(ctx, { summary: `${action} ${watchRoute(source)}` });
    });
    if (res.writableEnded) return;
    if (watch)
      audit(ctx, {
        principalId: owner,
        action: instruction ? "watch.save" : "watch.pause",
        resource: watch.id,
        scopeLabel: scope,
      });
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

function pushRoute(
  endpoint: typeof APP_PUSH | typeof INBOX_PUSH,
  verify: (ctx: BaseCtx, body: string) => Promise<boolean> | boolean,
  route: (body: string) => string | undefined,
): Route<BaseCtx> {
  return {
    ...endpoint,
    auth: "public",
    tenant: "none",
    async handle(ctx) {
      const { deps, req, res } = ctx;
      let target;
      try {
        const body = await readRawBody(req);
        if (!(await verify(ctx, body))) return sendJson(res, 401, { error: "unauthorized" });
        target = route(body);
      } catch (error) {
        if (error instanceof PayloadTooLargeError) return sendJson(res, 413, { error: "payload_too_large" });
        reportFailure("Invalid watch notification", error);
        return sendJson(res, 400, { error: "invalid_notification" });
      }
      if (target) await deps.watchers.notify(target);
      sendJson(res, 202, { ok: true });
    },
  };
}
export const gmailPushRoute = pushRoute(
  INBOX_PUSH,
  ({ deps, req }) => !!deps.gmailPubSub && verifyGmailPush(req.headers.authorization, deps.gmailPubSub),
  (body) => mailboxRoute(gmailNotification(body).email),
);
export const appPushRoute = pushRoute(
  APP_PUSH,
  ({ deps, req }, body) =>
    !!deps.composioWebhookSecret && verifiedAppPush(deps.composioWebhookSecret, req.headers, body),
  appNotification,
);
