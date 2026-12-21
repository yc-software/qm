import { z } from "zod";
import type { Tenant } from "../tenants/context.ts";
import { appConnection } from "../api/routes/composio-proxy.ts";
import { ACCOUNT_ID, type ConnectionContext } from "../api/routes/composio.ts";
import { gmailApi, gmailProfile, gmailMessage, type GmailMessage } from "./gmail-api.ts";
import { gmailHistory, gmailInbox, historyCursor, registerGmailWatch, type GmailPushConfig } from "./gmail-push.ts";

const mailbox = z.strictObject({
  kind: z.literal("gmail"),
  accountId: z.union([z.enum(["default", "personal"]), z.string().regex(ACCOUNT_ID)]),
  email: z.email().toLowerCase(),
  topic: z.string().min(1).optional(),
});
export const watchSource = z.discriminatedUnion("kind", [
  mailbox,
  z.strictObject({ kind: z.literal("slack"), teamId: z.string().min(1), channelId: z.string().min(1) }),
]);
export type WatchSource = z.infer<typeof watchSource>;
export const mailboxRoute = (email: string) => `gmail:${email}`;
export const channelRoute = (team: string, channel: string) => `slack:${team}:${channel}`;
export const watchRoute = (source: WatchSource) =>
  source.kind === "gmail" ? mailboxRoute(source.email) : channelRoute(source.teamId, source.channelId);

export interface InboxState {
  cursor?: string;
  expiresAt?: number;
  lastCheckedAt?: number;
  createdAt: number;
}

export const checkMinutes = 10;
const renewAhead = 86_400_000;

export function inboxConnection(deps: ConnectionContext["deps"], config?: GmailPushConfig) {
  return async (tenant: Tenant, owner: string, { accountId, email, topic }: z.infer<typeof mailbox>) => {
    if (!config || (topic && config.topic !== topic)) throw new Error("Gmail push is not configured for this feed.");
    const access =
      accountId === "default" || accountId === "personal"
        ? await deps.keychain?.connectorAccessToken("gmail.googleapis.com", owner, accountId)
        : await appConnection(deps, tenant, owner, accountId, "gmail");
    if (!access) throw new Error("Reconnect the Gmail account used by this watch.");
    const request = gmailApi(access);
    const profile = await gmailProfile(request, email);
    return {
      async start(cursor?: string) {
        const watch = topic ? await registerGmailWatch(request, topic) : undefined;
        return {
          cursor: cursor ?? watch?.historyId ?? historyCursor(profile.historyId),
          expiresAt: watch?.expiresAt,
          nextCheckAt: 0,
        };
      },
      async sync(
        state: InboxState,
        emit: (id: string, refs: { messageId: string; threadId: string }) => Promise<void>,
        save: (patch: Partial<InboxState>) => Promise<unknown>,
      ) {
        const now = Date.now();
        let { cursor, expiresAt } = state;
        if (!cursor) throw new Error("Missing inbox checkpoint");
        if (topic && (expiresAt ?? 0) <= now + renewAhead) {
          ({ expiresAt } = await registerGmailWatch(request, topic));
          await save({ expiresAt });
        }
        async function deliver(ref: GmailMessage) {
          const message = ref.labelIds && ref.threadId ? ref : await gmailMessage(request, ref.id, "minimal");
          if (!message?.labelIds?.includes("INBOX") || message.labelIds.includes("SENT")) return;
          if (!message.id || !message.threadId) throw new Error("Missing Gmail message or thread ID");
          await emit(message.id, { messageId: message.id, threadId: message.threadId });
        }
        if (cursor !== profile.historyId) {
          const latest = await gmailHistory(request, cursor, deliver, {
            historyType: "messageAdded",
            checkpoint: (cursor) => save({ cursor }),
          });
          if (latest === null) await gmailInbox(request, deliver, state.lastCheckedAt ?? state.createdAt);
          cursor = latest ?? historyCursor(profile.historyId);
        }
        const repairAt = (Math.floor(now / 60_000) + checkMinutes) * 60_000;
        return { cursor, nextCheckAt: Math.min(repairAt, (expiresAt ?? Infinity) - renewAhead) };
      },
    };
  };
}
