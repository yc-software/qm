import { z } from "zod";
import type { Tenant } from "../tenants/context.ts";
import { hasChannelAccess, type DirectoryStore } from "../directory/directory-store.ts";
import type { IngestEvent } from "../surface-cache/types.ts";
import { shouldProcessMessage } from "../slack/message-gating.ts";
import type { ScopeId } from "../types.ts";
import type { ConnectionContext } from "../api/routes/composio.ts";
import type { ApiCtx } from "../api/routes/route.ts";
import { workspaceTeamId } from "../api/routes/slack-native.ts";
import { gmailOptions, gmailSetup, inboxConnection, mailbox, mailboxRoute } from "./gmail-watch.ts";
import type { Config } from "../config.ts";

const channel = z.strictObject({ kind: z.literal("slack"), teamId: z.string().min(1), channelId: z.string().min(1) });
export const watchSource = z.union([mailbox, channel]);
export type WatchSource = z.infer<typeof watchSource>;

export async function watchAccounts(ctx: ApiCtx) {
  if (ctx.url.searchParams.get("accounts") === "slack") return { teamId: (await workspaceTeamId(ctx)) ?? null };
}
export const watchOptions = (deps: ApiCtx["deps"], group: boolean) => ({ gmail: gmailOptions(deps, group) });

export async function watchSetup(ctx: ApiCtx, source: WatchSource, enabling: boolean) {
  if (source.kind === "gmail") return gmailSetup(ctx.deps, source);
  const wrongTeam = enabling && source.teamId !== (await workspaceTeamId(ctx));
  return { registration: undefined, error: wrongTeam ? "wrong_workspace" : undefined };
}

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
  context: object;
  authorize?: () => Promise<void>;
  start(cursor?: string): Promise<Partial<WatchState> & { route?: string }>;
  sync(
    state: WatchState,
    emit: (messages: Pick<WatchEvent, "id" | "refs">[]) => Promise<unknown>,
    save: (patch: Partial<WatchState>) => Promise<unknown>,
  ): Promise<Partial<WatchState>>;
}

export interface WatchEvent {
  route: string;
  id: string;
  refs: object;
  at: number;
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
    at: Math.floor(Number(event.ts) * 1000),
    refs: { ts: event.ts, threadTs: event.sub, authorId: event.authorId },
  };
}

export interface WatchConnector {
  open?(tenant: Tenant, owner: string, scope: ScopeId): Promise<Subscription>;
  allowed?(tenant: Tenant, owner: string): Promise<boolean>;
}

export function watchConnectors(
  deps: ConnectionContext["deps"] & { directory: Pick<DirectoryStore, "channelRosters"> },
  config: Config,
) {
  const inbox = inboxConnection(deps, config);
  return (source: WatchSource): WatchConnector => {
    switch (source.kind) {
      case "gmail":
        return { open: (tenant, owner, scope) => inbox(tenant, owner, source, scope) };
      case "slack":
        return { allowed: (tenant, owner) => hasChannelAccess(deps.directory, tenant, source.channelId, owner) };
    }
  };
}
