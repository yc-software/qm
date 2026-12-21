import { z } from "zod";
import type { IngestEvent } from "../surface-cache/types.ts";
import type { Tenant } from "../tenants/context.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import { ACCOUNT_ID } from "./composio.ts";
import { mailboxAccounts, type gmailAccounts } from "./gmail-accounts.ts";
import { rosterIds } from "../directory/person.ts";
import { GmailApiError } from "./gmail-api.ts";
import {
  gmailHistory,
  gmailInbox,
  historyCursor,
  registerGmailWatch,
  type GmailPushConfig,
  type Message,
} from "./gmail-push.ts";

export const watchSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("gmail"),
    accountId: z.union([z.enum(mailboxAccounts), z.string().regex(ACCOUNT_ID)]),
    email: z.email().toLowerCase(),
    topic: z.string().min(1).optional(),
  }),
  z.strictObject({ kind: z.literal("slack"), teamId: z.string().min(1), channelId: z.string().min(1) }),
]);

export type WatchSource = z.infer<typeof watchSource>;
export interface WatchEvent {
  id: string;
  at?: number;
  refs: Record<string, string | null | undefined>;
}

export class WatchAccessDenied extends Error {}

const mailboxRoute = (email: string) => `gmail:${email}`;
export function mailboxNotice({ email, historyId }: { email: string; historyId: string }) {
  return {
    route: mailboxRoute(email),
    cursor: historyId,
    newerThan: (cursor: string) => BigInt(historyId) > BigInt(cursor),
  };
}

export function watchRefs(source: WatchSource) {
  if (source.kind !== "gmail") return source;
  const { topic: _topic, ...refs } = source;
  return refs;
}

export function watchRoute(source: WatchSource) {
  return source.kind === "gmail" ? mailboxRoute(source.email) : `slack:${source.teamId}:${source.channelId}`;
}

export function slackWatchEvent(event: IngestEvent) {
  if (
    event.kind !== "channel" ||
    !event.source ||
    !event.authorId ||
    event.deleted ||
    event.editedAt ||
    event.bot ||
    event.self ||
    event.handled
  )
    return;
  const at = Number(event.ts) * 1000;
  if (!Number.isFinite(at)) return;
  const route = watchRoute({ kind: "slack", teamId: event.source.workspace, channelId: event.container });
  return { route, event: { id: event.ts, at, refs: { ts: event.ts, threadTs: event.sub, authorId: event.authorId } } };
}

type Checkpoint = { cursor: string; expiresAt?: number };

export const renewBefore = (now: number) => now + 86_400_000;

export const feedAvailable = (config: GmailPushConfig | undefined, topic?: string) =>
  Boolean(config && (!topic || topic === config.topic));

export function watchConnections(
  directory: Pick<DirectoryStore, "channelRosters">,
  accounts: ReturnType<typeof gmailAccounts>,
  config?: GmailPushConfig,
) {
  return (tenant: Tenant, source: WatchSource, owners?: string[]) => {
    if (source.kind === "slack") {
      let roster: Promise<Set<string> | undefined> | undefined;
      return async (owner: string) => {
        roster ??= directory.channelRosters?.(tenant, [source.channelId], owners ?? [owner]).then((rows) => {
          const ids = rows.get(source.channelId);
          return ids && new Set(ids);
        });
        const members = await roster;
        if (!members) throw new Error("Slack channel roster unavailable");
        if (!rosterIds(owner).some((id) => members.has(id)))
          throw new WatchAccessDenied("Channel membership not verified. Both you and the app must be in the channel.");
      };
    }
    return async (owner: string) => {
      if (!feedAvailable(config, source.topic)) throw new Error("Gmail push is not configured for this feed.");
      const { request, profile } = await accounts.open(tenant, owner, source);
      const { topic } = source;
      return {
        async start(cursor?: string): Promise<Checkpoint> {
          const registration = topic ? await registerGmailWatch(request, topic) : undefined;
          return {
            cursor: cursor ?? registration?.historyId ?? historyCursor(profile.historyId),
            expiresAt: registration?.expiresAt,
          };
        },
        async sync(
          state: Checkpoint,
          since: number,
          emit: (event: WatchEvent) => Promise<void>,
          save: (patch: Partial<Checkpoint>) => Promise<unknown>,
        ) {
          if (topic && (state.expiresAt ?? 0) <= renewBefore(Date.now())) {
            const { expiresAt } = await registerGmailWatch(request, topic);
            await save({ expiresAt });
          }
          async function deliver(message: Message) {
            if (!message.labelIds || !message.threadId) {
              try {
                message = await request(`messages/${encodeURIComponent(message.id)}?format=minimal`);
              } catch (error) {
                if (error instanceof GmailApiError && error.status === 404) return;
                throw error;
              }
            }
            if (!message.labelIds?.includes("INBOX") || message.labelIds.includes("SENT")) return;
            if (!message.id || !message.threadId) throw new Error("Missing Gmail message or thread ID");
            await emit({ id: message.id, refs: { messageId: message.id, threadId: message.threadId } });
          }
          const latest = await gmailHistory(request, state.cursor, deliver, {
            historyType: "messageAdded",
            checkpoint: (cursor) => save({ cursor }),
          });
          if (latest === null) await gmailInbox(request, deliver, since);
          return latest ?? historyCursor(profile.historyId);
        },
      };
    };
  };
}
