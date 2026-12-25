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
import { orgId, type Config } from "../config.ts";
import type { PoolClient } from "pg";
import type { Rows, TenantDb } from "../persistence/pg-pool.ts";
import type { ClaimedRow } from "../tenants/claim.ts";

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
    emit: (messages: { id: string; threadId: string }[]) => Promise<unknown>,
    save: (patch: Partial<WatchState>) => Promise<unknown>,
  ): Promise<Partial<WatchState>>;
}

function channelEvent(event: IngestEvent) {
  if (event.kind !== "channel" || !event.source || !event.authorId) return;
  if (event.account || (event.surface ?? "slack") !== "slack") return;
  if (
    event.deleted ||
    event.editedAt ||
    event.bot ||
    event.self ||
    event.handled ||
    !shouldProcessMessage(event, event.source.assistant)
  )
    return;
  const at = Math.floor(Number(event.ts) * 1000);
  if (!Number.isSafeInteger(at)) return;
  return { route: channelRoute(event.source.workspace, event.container), container: event.container, id: event.ts, at };
}

export async function channelReceipts(client: PoolClient, events: IngestEvent[]) {
  const posts = events.map(channelEvent).filter((post) => post !== undefined);
  if (!posts.length) return [];
  const { rows } = await client.query<ClaimedRow>(
    `WITH added AS (
       INSERT INTO watch_receipts (tenant_id,watch_id,id)
       SELECT w.tenant_id,w.id,p.id FROM jsonb_to_recordset($1) p(route text,container text,id text,at bigint)
       JOIN watchers w ON w.json->>'route'=p.route AND w.json->>'enabled'='true'
       JOIN channel_messages m ON m.tenant_id=w.tenant_id AND m.org_id=$2 AND m.surface='slack' AND m.account=''
         AND m.container=p.container AND m.ts=p.id AND NOT m.deleted AND NOT m.bot AND NOT m.self
       WHERE w.tenant_id=qm_bound_tenant() AND p.at >= (w.json->>'createdAt')::bigint
       ORDER BY w.id,p.id ON CONFLICT DO NOTHING RETURNING tenant_id, watch_id
     ) SELECT DISTINCT tenant_id AS "tenantId", watch_id AS id FROM added`,
    [JSON.stringify(posts), orgId()],
  );
  return rows;
}

export async function watchReferences(db: TenantDb, source: WatchSource, rows: Rows) {
  if (source.kind === "gmail") return rows.map(({ id, thread_id }) => ({ messageId: id, threadId: thread_id }));
  const messages = await db.q(
    `SELECT ts, deleted, sub AS "threadTs", author_id AS "authorId" FROM channel_messages
     JOIN channel_state USING (tenant_id,org_id,surface,account,container)
     WHERE tenant_id=qm_bound_tenant() AND org_id=$1 AND surface='slack' AND account='' AND container=$2
       AND ts=ANY($3) AND source->>'workspace'=$4`,
    [orgId(), source.channelId, rows.map((row) => row.id), source.teamId],
  );
  if (messages.length !== rows.length) throw new Error("Channel receipt has no matching message in this workspace");
  const byId = new Map(messages.map(({ deleted, ...ref }) => [ref.ts, deleted ? null : ref]));
  return rows.map((row) => byId.get(row.id));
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
