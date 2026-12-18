import { z } from "zod";
import type { Tenant } from "../tenants/context.ts";
import { personalScope, type ScopeId } from "../types.ts";
import { credentialHandle, KeychainError, standingConnectorGrant } from "../credentials/keychain.ts";
import { activePrincipal } from "../api/routes/shared.ts";
import { appConnection, isProxyAccount } from "../api/routes/composio-proxy.ts";
import type { ConnectionContext } from "../api/routes/composio.ts";
import { gmailApi, gmailProfile, gmailMessage, type GmailMessage } from "./gmail-api.ts";
import { gmailHistory, gmailInbox, historyCursor, registerGmailWatch } from "./gmail-push.ts";
import type { Config } from "../config.ts";
import { subscribeInbox } from "./app-push.ts";
import { forEachConcurrent } from "../util/async.ts";
import type { Subscription } from "./watch-sources.ts";

const address = { kind: z.literal("gmail"), email: z.email().toLowerCase() };
export const mailbox = z.union([
  z.strictObject({
    ...address,
    accountId: z.enum(["default", "personal"]),
    topic: z.string().min(1).optional(),
  }),
  z.strictObject({ ...address, accountId: z.string().refine(isProxyAccount), webhook: z.literal(true).optional() }),
  z.strictObject({ ...address, grantId: z.string().min(1) }),
]);
export const checkMinutes = 10;
const renewAhead = 86_400_000;
const host = "gmail.googleapis.com";

type FeedConfig = Pick<Config, "gmailPubSub" | "composioWebhookSecret">;
type PushConfig = FeedConfig & Pick<Config, "publicUrl" | "workers">;
export const mailboxRoute = (email: string) => `gmail:${email}`;
export function gmailOptions({ gmailPubSub, composioWebhookSecret }: FeedConfig, group = false) {
  return {
    configured: Boolean(gmailPubSub),
    topic: group ? undefined : gmailPubSub?.topic,
    ...(!group && composioWebhookSecret && { webhook: true }),
  };
}

async function grantedInbox(
  deps: ConnectionContext["deps"],
  tenant: Tenant,
  owner: string,
  scope: ScopeId,
  grantId: string,
) {
  const kc = deps.keychain;
  const match = kc && (await standingConnectorGrant(kc, scope, host, grantId));
  if (!kc || !match || match.grant.botActor || !(await activePrincipal(deps, match.credential.ownerId)))
    throw new KeychainError(410, "An active standing Gmail grant in this group is required.");
  const { credential, grant } = match;
  const { materialized, commit } = await kc.prepareMaterialize(grant.id, scope, owner);
  if (materialized.kind !== "env" || !materialized.env[0]?.value) throw new Error("Missing granted connector token");
  await commit();
  deps.auditLog.record(tenant, {
    at: Date.now(),
    principalId: owner,
    action: "watch.grant",
    resource: grant.id,
    scopeLabel: scope,
  });
  return { access: materialized.env[0].value, credential: credentialHandle(credential), commit };
}

export function gmailSetup(config: FeedConfig, source: z.infer<typeof mailbox>) {
  const topic = "topic" in source ? source.topic : undefined;
  const webhookAccount = "webhook" in source && source.webhook ? source.accountId : undefined;
  const feed = gmailOptions(config);
  const available = webhookAccount ? feed.webhook : feed.configured && (!topic || feed.topic === topic);
  let registration;
  if (webhookAccount)
    registration = {
      start: "Enable the app’s inbox trigger (may deliver full emails to this server even while paused) for",
      pause: "Pause local checks only (the app trigger stays active) for",
    };
  else if (topic) registration = { start: "Allow registration and renewal (may replace an existing feed) for" };
  return { topic, webhookAccount, registration, error: available ? undefined : "gmail_push_unavailable" };
}

export function inboxConnection(deps: ConnectionContext["deps"], config: PushConfig) {
  return async (
    tenant: Tenant,
    owner: string,
    source: z.infer<typeof mailbox>,
    scope = personalScope(owner),
  ): Promise<Subscription> => {
    const { email, kind } = source;
    const { topic, webhookAccount, error } = gmailSetup(config, source);
    if (error) throw new Error("Gmail push is not configured for this feed.");
    const grant = "grantId" in source ? await grantedInbox(deps, tenant, owner, scope, source.grantId) : undefined;
    const accountId = "accountId" in source ? source.accountId : undefined;
    const app = isProxyAccount(accountId) ? await appConnection(deps, tenant, owner, accountId, "gmail") : null;
    const access =
      accountId === "default" || accountId === "personal"
        ? await deps.keychain?.connectorAccessToken(host, owner, accountId)
        : (grant?.access ?? app?.send);
    if (!access) throw new Error("Reconnect the Gmail account used by this watch.");
    const request = gmailApi(access);
    const profile = await gmailProfile(request, email);
    return {
      async start(cursor) {
        const result = await request<{ resultSizeEstimate?: number }>(
          "messages?q=in%3Ainbox&maxResults=1&fields=resultSizeEstimate",
        );
        const count = result?.resultSizeEstimate;
        if (count === undefined || !Number.isInteger(count) || count < 0)
          throw new Error("Gmail did not confirm inbox search access.");
        const watch = topic ? await registerGmailWatch(request, topic) : undefined;
        let route;
        if (webhookAccount) {
          if (!app || !config.publicUrl || !config.composioWebhookSecret)
            throw new Error("Public URL and signing secret required for app triggers");
          route = await subscribeInbox(app, webhookAccount, config.composioWebhookSecret, config.publicUrl);
        }
        return {
          ...(route && { route }),
          cursor: cursor ?? watch?.historyId ?? historyCursor(profile.historyId),
          expiresAt: watch?.expiresAt,
          nextCheckAt: 0,
        };
      },
      context: { kind, email, accountId, credential: grant?.credential },
      authorize: grant?.commit,
      async sync(state, emit, save) {
        const now = Date.now();
        let { cursor, expiresAt } = state;
        if (!cursor) throw new Error("Missing inbox checkpoint");
        if (topic && (expiresAt ?? 0) <= now + renewAhead) {
          ({ expiresAt } = await registerGmailWatch(request, topic));
          await save({ expiresAt });
        }
        async function deliver(page: GmailMessage[]) {
          if (!page.length) return;
          await emit(
            page.map(({ id, threadId }) => {
              if (!id || !threadId) throw new Error("Missing Gmail message or thread ID");
              return { id, threadId };
            }),
          );
        }
        if (cursor !== profile.historyId) {
          const latest = await gmailHistory(
            request,
            cursor,
            async (page) => {
              const inbox: GmailMessage[] = [];
              await forEachConcurrent(page, config.workers, async (ref) => {
                const message = ref.labelIds && ref.threadId ? ref : await gmailMessage(request, ref.id, "minimal");
                if (message?.labelIds?.includes("INBOX") && !message.labelIds.includes("SENT")) inbox.push(message);
              });
              await deliver(inbox);
            },
            {
              historyType: "messageAdded",
              checkpoint: (cursor) => save({ cursor }),
            },
          );
          if (latest === null)
            await gmailInbox(
              request,
              deliver,
              `after:${Math.floor((state.lastCheckedAt ?? state.createdAt) / 1000)} -in:sent`,
            );
          cursor = latest ?? historyCursor(profile.historyId);
        }
        const repairAt = (Math.floor(now / 60_000) + checkMinutes) * 60_000;
        return { cursor, nextCheckAt: Math.min(repairAt, (expiresAt ?? Infinity) - renewAhead) };
      },
    };
  };
}
