import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import { APP_PUSH } from "../../plugins/chassis/src/inbox-push.ts";
import type { appConnection } from "../api/routes/composio-proxy.ts";
import { constantTimeEqual, hashId } from "../util/crypto.ts";
import { getVerifier } from "../webhooks/verifiers.ts";

const message = "composio.trigger.message";
const trigger = "GMAIL_NEW_GMAIL_MESSAGE";
const route = (user: string, account: string, id: string) => `app:${hashId([user, account, id], 32)}`;

export async function subscribeInbox(
  app: NonNullable<Awaited<ReturnType<typeof appConnection>>>,
  accountId: string,
  secret: string,
  publicUrl: string,
) {
  const url = new URL(APP_PUSH.path, publicUrl).href;
  if (!url.startsWith("https://")) throw new Error("App push requires a public HTTPS URL");
  const subscriptions = await app.request("/webhook_subscriptions");
  if (
    !Array.isArray(subscriptions.items) ||
    !subscriptions.items.some(
      (s) =>
        s.version === "V3" &&
        s.webhook_url === url &&
        s.enabled_events?.includes(message) &&
        typeof s.secret === "string" &&
        constantTimeEqual(s.secret, secret),
    )
  )
    throw new Error(`Configure a matching V3 ${message} subscription at ${url} first.`);
  const result = await app.request(`/trigger_instances/${trigger}/upsert`, {
    connected_account_id: accountId,
    user_id: app.userId,
    type: "webhook",
    trigger_config: { labelIds: "INBOX" },
  });
  if (result.type !== "webhook" || typeof result.trigger_id !== "string" || !result.trigger_id)
    throw new Error(`App did not register a realtime trigger: ${String(result.fallback_reason ?? result.type)}`);
  return route(app.userId, accountId, result.trigger_id);
}

export function verifiedAppPush(secret: string, headers: IncomingHttpHeaders, rawBody: string) {
  const signature = headers["webhook-signature"];
  if (typeof signature !== "string") return false;
  return (
    getVerifier("standard-webhooks")!.verify({
      secret: Buffer.from(secret).toString("base64"),
      rawBody,
      headers: { ...headers, "webhook-signature": signature.includes(",") ? signature : `v1,${signature}` },
    }) === true
  );
}

const notification = z.object({
  type: z.literal(message),
  metadata: z.object({
    trigger_slug: z.literal(trigger),
    user_id: z.string().min(1),
    connected_account_id: z.string().min(1),
    trigger_id: z.string().min(1),
  }),
});
export function appNotification(body: string) {
  const parsed = notification.safeParse(JSON.parse(body));
  if (!parsed.success) return;
  const { user_id, connected_account_id, trigger_id } = parsed.data.metadata;
  return route(user_id, connected_account_id, trigger_id);
}
