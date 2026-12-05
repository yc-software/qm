import type { PoolClient } from "pg";
import { driveLockKey } from "../drive/drive-store.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { claimRows, type ClaimedRow } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";

export type ConnectionState = "proposed" | "requested" | "active" | "paused" | "ended";
export type ReplyRule = "ask" | "auto" | "direct";
export type ExchangeState = "proposed" | "waiting" | "held" | "released" | "declined" | "cancelled";
export type HoldReason = "owner_review" | "not_covered" | "file_changed" | "file_unread";
export type ConfirmAction = "send" | "connect" | "release";

export interface DrivePin {
  path: string;
  seq: number;
}

export interface ReplySource extends DrivePin {
  pinned: boolean;
  unread?: "not_text" | "too_large";
}

export interface BotConnection {
  id: string;
  sourceRootId: string;
  targetRootId: string;
  state: ConnectionState;
  replyRule: ReplyRule;
  pins: DrivePin[];
  stalePins: string[];
  hasHeld: boolean;
  audienceHash: string;
  version: number;
  requestedBy: string;
  approvedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotExchange {
  id: string;
  connectionId: string;
  asker: string;
  question: string;
  state: ExchangeState;
  holdReason?: HoldReason;
  draft?: string;
  sources: ReplySource[];
  reply?: string;
  releasedBy?: string;
  createdAt: number;
  closedAt?: number;
  deliveredAt?: number;
  failedReason?: string;
}

export interface ExchangeCursor {
  at: number;
  id: string;
}

type ConnectionPatch = Partial<Pick<BotConnection, "state" | "replyRule" | "pins" | "audienceHash" | "requestedBy">> & {
  approvedBy?: string | null;
};

export type ExchangePatch = Partial<
  Pick<
    BotExchange,
    "state" | "holdReason" | "draft" | "sources" | "reply" | "releasedBy" | "closedAt" | "deliveredAt" | "failedReason"
  >
>;

export interface LockedConnection {
  connection: BotConnection;
  exchange(id: string): Promise<BotExchange | null>;
  update(patch: ConnectionPatch): Promise<BotConnection>;
  settle(id: string, from: readonly ExchangeState[], patch: ExchangePatch): Promise<BotExchange | null>;
  open(exchange: Pick<BotExchange, "id" | "asker" | "question" | "state">): Promise<BotExchange>;
  drop(id: string): Promise<boolean>;
  end(): Promise<void>;
  changedPins(pins: readonly DrivePin[]): Promise<string[]>;
}

export interface BotConnectionStore {
  connection(tenant: Tenant, id: string): Promise<BotConnection | null>;
  connectionsOf(tenant: Tenant, rootIds: readonly string[]): Promise<BotConnection[]>;
  exchange(tenant: Tenant, id: string): Promise<BotExchange | null>;
  exchangesOf(tenant: Tenant, connectionIds: readonly string[], before?: ExchangeCursor): Promise<BotExchange[]>;
  waitingIn(tenant: Tenant, connectionId: string): Promise<string[]>;
  pair(
    tenant: Tenant,
    seed: Pick<
      BotConnection,
      "id" | "sourceRootId" | "targetRootId" | "state" | "replyRule" | "audienceHash" | "requestedBy"
    >,
    codeHash?: string,
  ): Promise<BotConnection | null>;
  locked<T>(tenant: Tenant, connectionId: string, work: (held: LockedConnection) => Promise<T>): Promise<T | null>;
  mintCode(
    tenant: Tenant,
    code: { codeHash: string; targetRootId: string; createdBy: string; expiresAt: number },
  ): Promise<void>;
  codeTarget(tenant: Tenant, codeHash: string): Promise<{ targetRootId: string; createdBy: string } | null>;
  claimUnsettled(): Promise<ClaimedRow[]>;
}

type Row = Record<string, unknown>;

export const EXCHANGE_PAGE = 20;

const changedPinsOf = (pins: string): string =>
  `SELECT pin.path FROM jsonb_to_recordset(${pins}) AS pin(path text, seq bigint)
    WHERE (SELECT head.seq FROM drive_revisions head
            WHERE head.tenant_id = bot_connections.tenant_id AND head.root_id = bot_connections.target_root_id
              AND head.path = pin.path
            ORDER BY head.seq DESC LIMIT 1) IS DISTINCT FROM pin.seq`;

const CONNECTION = `id, source_root_id, target_root_id, state, reply_rule, pins, audience_hash, version, requested_by,
  approved_by, created_at, updated_at, ARRAY(${changedPinsOf("bot_connections.pins")}) AS stale_pins,
  EXISTS (SELECT 1 FROM bot_exchanges held
           WHERE held.tenant_id = bot_connections.tenant_id AND held.connection_id = bot_connections.id
             AND held.state = 'held') AS has_held`;
const EXCHANGE =
  "id, connection_id, asker, question, state, hold_reason, draft, sources, reply, released_by, created_at, closed_at, delivered_at, failed_reason";

const CONNECTION_COLUMNS: Record<keyof ConnectionPatch, string> = {
  state: "state",
  replyRule: "reply_rule",
  pins: "pins",
  audienceHash: "audience_hash",
  requestedBy: "requested_by",
  approvedBy: "approved_by",
};

const EXCHANGE_COLUMNS: Record<keyof ExchangePatch, string> = {
  state: "state",
  holdReason: "hold_reason",
  draft: "draft",
  sources: "sources",
  reply: "reply",
  releasedBy: "released_by",
  closedAt: "closed_at",
  deliveredAt: "delivered_at",
  failedReason: "failed_reason",
};

function toConnection(r: Row): BotConnection {
  return {
    id: r.id as string,
    sourceRootId: r.source_root_id as string,
    targetRootId: r.target_root_id as string,
    state: r.state as ConnectionState,
    replyRule: r.reply_rule as ReplyRule,
    pins: r.pins as DrivePin[],
    stalePins: r.stale_pins as string[],
    hasHeld: r.has_held === true,
    audienceHash: r.audience_hash as string,
    version: Number(r.version),
    requestedBy: r.requested_by as string,
    ...(r.approved_by != null ? { approvedBy: r.approved_by as string } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toExchange(r: Row): BotExchange {
  return {
    id: r.id as string,
    connectionId: r.connection_id as string,
    asker: r.asker as string,
    question: r.question as string,
    state: r.state as ExchangeState,
    ...(r.hold_reason != null ? { holdReason: r.hold_reason as HoldReason } : {}),
    ...(r.draft != null ? { draft: r.draft as string } : {}),
    sources: r.sources as ReplySource[],
    ...(r.reply != null ? { reply: r.reply as string } : {}),
    ...(r.released_by != null ? { releasedBy: r.released_by as string } : {}),
    createdAt: Number(r.created_at),
    ...(r.closed_at != null ? { closedAt: Number(r.closed_at) } : {}),
    ...(r.delivered_at != null ? { deliveredAt: Number(r.delivered_at) } : {}),
    ...(r.failed_reason != null ? { failedReason: r.failed_reason as string } : {}),
  };
}

function assignments<P extends object>(patch: P, columns: Record<keyof P, string>, offset: number) {
  const keys = Object.keys(patch) as Array<keyof P & string>;
  return {
    sets: keys.map((key, i) => `${columns[key]} = $${offset + i}`),
    values: keys.map((key) => (Array.isArray(patch[key]) ? JSON.stringify(patch[key]) : (patch[key] ?? null))),
  };
}

function lockedConnection(client: PoolClient, tenant: Tenant, connection: BotConnection): LockedConnection {
  const held: LockedConnection = {
    connection,
    async exchange(id) {
      const found = await client.query<Row>(
        `SELECT ${EXCHANGE} FROM bot_exchanges WHERE tenant_id = $1 AND connection_id = $2 AND id = $3`,
        [tenant.id, held.connection.id, id],
      );
      return found.rows[0] ? toExchange(found.rows[0]) : null;
    },
    async update(patch) {
      const { sets, values } = assignments(patch, CONNECTION_COLUMNS, 4);
      const updated = await client.query<Row>(
        `UPDATE bot_connections SET ${[...sets, "version = version + 1", "updated_at = $3"].join(", ")}
          WHERE tenant_id = $1 AND id = $2 RETURNING ${CONNECTION}`,
        [tenant.id, held.connection.id, Date.now(), ...values],
      );
      held.connection = toConnection(updated.rows[0]!);
      return held.connection;
    },
    async settle(id, from, patch) {
      const { sets, values } = assignments(patch, EXCHANGE_COLUMNS, 5);
      const settled = await client.query<Row>(
        `UPDATE bot_exchanges SET ${sets.join(", ")}
          WHERE tenant_id = $1 AND connection_id = $2 AND id = $3 AND state = ANY($4::text[]) RETURNING ${EXCHANGE}`,
        [tenant.id, held.connection.id, id, [...from], ...values],
      );
      return settled.rows[0] ? toExchange(settled.rows[0]) : null;
    },
    async open(exchange) {
      const opened = await client.query<Row>(
        `INSERT INTO bot_exchanges (tenant_id, id, connection_id, asker, question, state, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${EXCHANGE}`,
        [tenant.id, exchange.id, held.connection.id, exchange.asker, exchange.question, exchange.state, Date.now()],
      );
      return toExchange(opened.rows[0]!);
    },
    async drop(id) {
      const dropped = await client.query(
        "DELETE FROM bot_exchanges WHERE tenant_id = $1 AND connection_id = $2 AND id = $3 AND state = 'proposed'",
        [tenant.id, held.connection.id, id],
      );
      await client.query(
        `DELETE FROM bot_connections unsent WHERE tenant_id = $1 AND id = $2 AND state = 'proposed'
            AND NOT EXISTS (SELECT 1 FROM bot_exchanges asked
                             WHERE asked.tenant_id = unsent.tenant_id AND asked.connection_id = unsent.id)`,
        [tenant.id, held.connection.id],
      );
      return dropped.rowCount === 1;
    },
    async end() {
      await held.update({ state: "ended", replyRule: "ask", approvedBy: null, pins: [] });
      const open = [tenant.id, held.connection.id];
      await client.query(
        "DELETE FROM bot_exchanges WHERE tenant_id = $1 AND connection_id = $2 AND state = 'proposed'",
        open,
      );
      await client.query(
        `UPDATE bot_exchanges SET state = 'cancelled', closed_at = $3
          WHERE tenant_id = $1 AND connection_id = $2 AND state = ANY('{waiting,held}'::text[])`,
        [...open, Date.now()],
      );
    },
    async changedPins(pins) {
      if (!pins.length) return [];
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        driveLockKey(held.connection.targetRootId),
      ]);
      const changed = await client.query<Row>(
        `SELECT changed.path FROM bot_connections, LATERAL (${changedPinsOf("$3::jsonb")}) changed
          WHERE bot_connections.tenant_id = $1 AND bot_connections.id = $2`,
        [tenant.id, held.connection.id, JSON.stringify(pins)],
      );
      return changed.rows.map((row) => row.path as string);
    },
  };
  return held;
}

export function createPostgresBotConnectionStore(connectionString: string): BotConnectionStore {
  const pg = createPgPool(connectionString);

  return {
    async connection(tenant, id) {
      const [row] = await pg
        .forTenant(tenant)
        .q(`SELECT ${CONNECTION} FROM bot_connections WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]);
      return row ? toConnection(row) : null;
    },

    async connectionsOf(tenant, rootIds) {
      if (!rootIds.length) return [];
      const rows = await pg.forTenant(tenant).q(
        `SELECT ${CONNECTION} FROM bot_connections
          WHERE tenant_id = $1 AND (source_root_id = ANY($2::text[]) OR target_root_id = ANY($2::text[]))
          ORDER BY updated_at DESC`,
        [tenant.id, [...rootIds]],
      );
      return rows.map(toConnection);
    },

    async exchange(tenant, id) {
      const [row] = await pg
        .forTenant(tenant)
        .q(`SELECT ${EXCHANGE} FROM bot_exchanges WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]);
      return row ? toExchange(row) : null;
    },

    async exchangesOf(tenant, connectionIds, before) {
      if (!connectionIds.length) return [];
      const of =
        "FROM bot_exchanges WHERE tenant_id = $1 AND connection_id = wanted.connection_id AND (created_at, id) < ($3::bigint, $4::text)";
      const rows = await pg.forTenant(tenant).q(
        `SELECT listed.* FROM unnest($2::text[]) AS wanted(connection_id)
          CROSS JOIN LATERAL (
            (SELECT ${EXCHANGE} ${of} ORDER BY created_at DESC, id DESC LIMIT ${EXCHANGE_PAGE})
            UNION
            (SELECT ${EXCHANGE} ${of} AND state = ANY (ARRAY['proposed', 'waiting', 'held']))
          ) listed
          ORDER BY listed.created_at DESC, listed.id DESC`,
        [tenant.id, [...connectionIds], before?.at ?? Number.MAX_SAFE_INTEGER, before?.id ?? ""],
      );
      return rows.map(toExchange);
    },

    async waitingIn(tenant, connectionId) {
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT id FROM bot_exchanges WHERE tenant_id = $1 AND connection_id = $2 AND state = 'waiting'", [
          tenant.id,
          connectionId,
        ]);
      return rows.map((row) => row.id as string);
    },

    async pair(tenant, seed, codeHash) {
      const now = Date.now();
      return pg.forTenant(tenant).transaction(async (client) => {
        const redeemed =
          codeHash === undefined ||
          (
            await client.query(
              `DELETE FROM bot_connect_codes
                WHERE tenant_id = $1 AND code_hash = $2 AND target_root_id = $3 AND expires_at >= $4`,
              [tenant.id, codeHash, seed.targetRootId, now],
            )
          ).rowCount === 1;
        if (!redeemed) return null;
        const paired = await client.query<Row>(
          `INSERT INTO bot_connections
           (tenant_id, id, source_root_id, target_root_id, state, reply_rule, audience_hash, requested_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $9, $6, $7, $8, $8)
         ON CONFLICT (tenant_id, source_root_id, target_root_id) DO UPDATE SET updated_at = bot_connections.updated_at
         RETURNING ${CONNECTION}`,
          [
            tenant.id,
            seed.id,
            seed.sourceRootId,
            seed.targetRootId,
            seed.state,
            seed.audienceHash,
            seed.requestedBy,
            now,
            seed.replyRule,
          ],
        );
        return toConnection(paired.rows[0]!);
      });
    },

    async locked(tenant, connectionId, work) {
      return pg.forTenant(tenant).transaction(async (client) => {
        const found = await client.query<Row>(
          `SELECT ${CONNECTION} FROM bot_connections WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [tenant.id, connectionId],
        );
        return found.rows[0] ? work(lockedConnection(client, tenant, toConnection(found.rows[0]))) : null;
      });
    },

    async mintCode(tenant, code) {
      await pg.forTenant(tenant).transaction(async (client) => {
        await client.query("DELETE FROM bot_connect_codes WHERE tenant_id = $1 AND expires_at < $2", [
          tenant.id,
          Date.now(),
        ]);
        await client.query(
          `INSERT INTO bot_connect_codes (tenant_id, code_hash, target_root_id, created_by, expires_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenant.id, code.codeHash, code.targetRootId, code.createdBy, code.expiresAt],
        );
      });
    },

    async codeTarget(tenant, codeHash) {
      const [row] = await pg.forTenant(tenant).q(
        `SELECT target_root_id, created_by FROM bot_connect_codes
          WHERE tenant_id = $1 AND code_hash = $2 AND expires_at >= $3`,
        [tenant.id, codeHash, Date.now()],
      );
      return row ? { targetRootId: row.target_root_id as string, createdBy: row.created_by as string } : null;
    },

    claimUnsettled: () => claimRows(pg, "claim_bot_exchanges"),
  };
}
