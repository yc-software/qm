import { z } from "zod";
import { INBOX_PUSH } from "../../../plugins/chassis/src/inbox-push.ts";
import { canManageGmail } from "../../auth/self-read-audience.ts";
import { gmailNotification, verifyGmailPush } from "../../connectors/gmail-push.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { PayloadTooLargeError, readRawBody, sendJson } from "../http.ts";
import { ACCOUNT_ID } from "../../connectors/composio.ts";
import { tenantOf, type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { requirePersonAuthority } from "./shared.ts";

const setup = z.strictObject({
  accountId: z.union([z.enum(["personal", "default"]), z.string().regex(ACCOUNT_ID)]),
  email: z.email().toLowerCase(),
  tasks: z.array(z.string().trim().min(1)).min(1),
  topic: z.string().min(1).optional(),
});

async function manage(ctx: ApiCtx) {
  const { capability, deps, res, params } = ctx;
  if (!requirePersonAuthority(ctx)) return;
  if (!capability || !canManageGmail(capability)) return sendJson(res, 403, { error: "private_connections" });
  const owner = capability.actorId;
  const tenant = tenantOf(ctx);
  const watches = deps.gmailWatches;
  const { config } = watches;
  if (ctx.method === "GET") {
    if (ctx.url.searchParams.has("accounts")) return sendJson(res, 200, await watches.accounts(tenant, owner));
    return sendJson(res, 200, {
      configured: Boolean(config),
      topic: config?.topic,
      watches: await watches.list(owner),
    });
  }
  try {
    if (params.id) {
      const current = await watches.get(owner, params.id);
      if (!current) return sendJson(res, 404, { error: "not_found" });
      if (
        !(await actionApproved(ctx, {
          summary: `Disable Gmail watch for ${current.email}`,
          shownBody: { tasks: current.tasks, accountId: current.accountId, topic: current.topic },
        }))
      )
        return;
      const watch = await watches.disable(tenant, owner, params.id);
      return watch ? sendJson(res, 200, { watch }) : sendJson(res, 404, { error: "not_found" });
    }
    const parsed = setup.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "bad_request" });
    if (!config || (parsed.data.topic && parsed.data.topic !== config.topic))
      return sendJson(res, 409, { error: "gmail_push_unavailable" });
    if (
      !(await actionApproved(ctx, {
        summary: `Set all inbox tasks for ${parsed.data.email} (${parsed.data.topic ? "QM registers and renews the watch" : "listen to the existing feed"})`,
      }))
    )
      return;
    return sendJson(res, 201, { watch: await watches.create(tenant, owner, parsed.data) });
  } catch (error) {
    reportFailure("Gmail watch setup", error);
    return sendJson(res, 400, { error: "gmail_setup_failed", message: errMessage(error) });
  }
}

export const gmailRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/gmail/watches", auth: "either", handle: manage },
  { method: "POST", path: "/v1/gmail/watches", auth: "either", handle: manage },
  { method: "POST", path: "/v1/gmail/watches/:id/disable", auth: "either", handle: manage },
];

export const gmailPushRoute: Route<BaseCtx> = {
  ...INBOX_PUSH,
  auth: "public",
  tenant: "none",
  async handle({ deps, req, res }) {
    const { config } = deps.gmailWatches;
    if (!config || !(await verifyGmailPush(req.headers.authorization, config)))
      return sendJson(res, 401, { error: "unauthorized" });
    let event;
    try {
      event = gmailNotification(await readRawBody(req));
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return sendJson(res, 413, { error: "payload_too_large" });
      return sendJson(res, 400, { error: "invalid_notification" });
    }
    await deps.gmailWatches.receive(event);
    sendJson(res, 202, { ok: true });
  },
};
