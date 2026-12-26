import { APP_PUSH, INBOX_PUSH } from "../../../plugins/chassis/src/inbox-push.ts";
import { appNotification, verifiedAppPush } from "../../connectors/app-push.ts";
import { gmailNotification, verifyGmailPush } from "../../connectors/gmail-push.ts";
import { mailboxRoute } from "../../connectors/gmail-watch.ts";
import { reportFailure } from "../../util/errors.ts";
import { readRawBody, sendJson } from "../http.ts";
import type { BaseCtx, Route } from "./route.ts";

async function receive({ deps, req, res, pathname }: BaseCtx) {
  const body = await readRawBody(req);
  let target;
  try {
    if (pathname === INBOX_PUSH.path) {
      if (!deps.gmailPubSub || !(await verifyGmailPush(req.headers.authorization, deps.gmailPubSub)))
        return sendJson(res, 401, { error: "unauthorized" });
      target = mailboxRoute(gmailNotification(body).email);
    } else {
      if (!deps.composioWebhookSecret || !verifiedAppPush(deps.composioWebhookSecret, req.headers, body))
        return sendJson(res, 401, { error: "unauthorized" });
      target = appNotification(body);
    }
  } catch (error) {
    reportFailure("Invalid watch notification", error);
    return sendJson(res, 400, { error: "invalid_notification" });
  }
  if (target) await deps.watchers.notify(target);
  sendJson(res, 202, { ok: true });
}

export const gmailPushRoutes: ReadonlyArray<Route<BaseCtx>> = [INBOX_PUSH, APP_PUSH].map((endpoint) => ({
  ...endpoint,
  auth: "public",
  tenant: "none",
  handle: receive,
}));
