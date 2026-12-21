import { z } from "zod";
import type { Tenant } from "../tenants/context.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import { rosterIds } from "../directory/person.ts";
import type { IngestEvent } from "../surface-cache/types.ts";
import { shouldProcessMessage } from "../slack/message-gating.ts";
import type { ScopeId } from "../types.ts";
import type { ConnectionContext } from "../api/routes/composio.ts";
import { mailbox, inboxConnection } from "./gmail-watch.ts";
import type { GmailPushConfig } from "./gmail-push.ts";

const channel = z.strictObject({ kind: z.literal("slack"), teamId: z.string().min(1), channelId: z.string().min(1) });
export const watchSource = z.union([mailbox, channel]);
export type WatchSource = z.infer<typeof watchSource>;
export const mailboxRoute = (email: string) => `gmail:${email}`;
const channelRoute = (team: string, channel: string) => `slack:${team}:${channel}`;
export const watchRoute = (source: WatchSource) =>
  source.kind === "gmail" ? mailboxRoute(source.email) : channelRoute(source.teamId, source.channelId);

export interface WatchState {
  createdAt: number;
  cursor?: string;
  expiresAt?: number;
  lastCheckedAt?: number;
  nextCheckAt?: number;
}

export interface Subscription {
  start(cursor?: string): Promise<Partial<WatchState>>;
  sync(
    state: WatchState,
    emit: (id: string, refs: object) => Promise<void>,
    save: (patch: Partial<WatchState>) => Promise<unknown>,
  ): Promise<Partial<WatchState>>;
}

export interface WatchEvent {
  route: string;
  id: string;
  at: number;
  refs: object;
}

export function channelEvent(event: IngestEvent): WatchEvent | undefined {
  if (event.kind !== "channel" || !event.source || !event.authorId) return;
  if (
    event.deleted ||
    event.editedAt ||
    event.bot ||
    event.self ||
    event.handled ||
    !shouldProcessMessage(event, event.source.assistant)
  )
    return;
  const teamId = event.source.workspace,
    channelId = event.container;
  return {
    route: channelRoute(teamId, channelId),
    id: event.ts,
    at: Number(event.ts) * 1000,
    refs: { kind: "slack", teamId, channelId, ts: event.ts, threadTs: event.sub, authorId: event.authorId },
  };
}

export interface WatchConnector {
  open?(tenant: Tenant, owner: string, scope: ScopeId): Promise<Subscription>;
  members?(tenant: Tenant, owners: string[]): Promise<(owner: string) => boolean>;
}

export function watchConnectors(
  deps: ConnectionContext["deps"] & { directory: Pick<DirectoryStore, "channelRosters"> },
  config?: GmailPushConfig,
) {
  const inbox = inboxConnection(deps, config);
  return (source: WatchSource): WatchConnector => {
    switch (source.kind) {
      case "gmail":
        return { open: (tenant, owner, scope) => inbox(tenant, owner, source, scope) };
      case "slack":
        return {
          async members(tenant, owners) {
            const roster = (await deps.directory.channelRosters?.(tenant, [source.channelId], owners))?.get(
              source.channelId,
            );
            if (!roster) throw new Error("Slack channel roster unavailable");
            const ids = new Set(roster);
            return (owner) => rosterIds(owner).some((id) => ids.has(id));
          },
        };
    }
  };
}
