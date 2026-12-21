import type { ConnectorTokenSource } from "./sources/adapter.ts";
import { conversationChanged, type IngressEntry } from "./ingress.ts";
import { GmailApiError, gmailApi, gmailHeader, gmailProfile, type GmailMessage } from "../connectors/gmail-api.ts";
import {
  gmailHistory,
  gmailInbox,
  historyCursor,
  registerGmailWatch,
  type GmailPushConfig,
} from "../connectors/gmail-push.ts";

export interface GmailCursor {
  email: string;
  historyId: string;
  expiresAt: number;
}

export function createGmailPushClient(tokens: ConnectorTokenSource, config: GmailPushConfig, fetchImpl = fetch) {
  async function client(owner: string) {
    const token = await tokens.connectorAccessToken("gmail.googleapis.com", owner, "personal");
    if (!token) throw new Error("Connect a personal Gmail account before enabling Gmail Pub/Sub.");
    return gmailApi(token, fetchImpl);
  }

  return {
    async watch(owner: string): Promise<GmailCursor> {
      if (!config.topic) throw new Error("Gmail Pub/Sub topic is required");
      const request = await client(owner);
      const { email } = await gmailProfile(request);
      return { email, ...(await registerGmailWatch(request, config.topic)) };
    },
    async changes(
      owner: string,
      loopId: string,
      cursor: GmailCursor,
      ingest: (entries: IngressEntry[]) => Promise<unknown>,
    ): Promise<string> {
      const request = await client(owner);
      const profile = await gmailProfile(request, cursor.email);
      const importMessage = async ({ id }: { id: string }) => {
        let message: GmailMessage;
        try {
          message = await request<GmailMessage>(`messages/${encodeURIComponent(id)}?format=metadata`);
        } catch (error) {
          if (error instanceof GmailApiError && error.status === 404) return;
          throw error;
        }
        const sent = message.labelIds?.includes("SENT") === true;
        if (!sent && !message.labelIds?.includes("INBOX")) return;
        const header = (name: string) => gmailHeader(message.payload, name);
        const at = Number(message.internalDate);
        if (!message.threadId || !Number.isFinite(at)) throw new Error("Gmail returned invalid message metadata");
        if (sent) {
          await ingest([conversationChanged({ loopId, sourceKey: message.threadId, source: "gmail" }, at)]);
          return;
        }
        await ingest([
          {
            loopId,
            source: "gmail",
            dedupeKey: message.threadId,
            summary: message.snippet ?? "New email",
            sourceAt: at,
            sourcePayload: {
              title: header("subject") ?? "(No subject)",
              from: header("from") ?? cursor.email,
              snippet: message.snippet ?? "New email",
              receivedAt: at,
              externalUrl: `https://mail.google.com/mail/u/${encodeURIComponent(cursor.email)}/#inbox/${message.threadId}`,
              gmail: {
                threadId: message.threadId,
                messageId: message.id,
                rfcMessageId: header("message-id"),
                subject: header("subject"),
                to: [header("reply-to") ?? header("from") ?? ""],
                accountEmail: cursor.email,
                accountType: "personal",
              },
            },
          },
        ]);
      };
      const latest = await gmailHistory(request, cursor.historyId, importMessage);
      if (latest) return latest;
      await gmailInbox(request, importMessage);
      return historyCursor(profile.historyId);
    },
  };
}
