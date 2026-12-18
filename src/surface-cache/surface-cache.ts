import { orgId as configOrgId } from "../config.ts";
import { ftsAnyWordSql } from "../persistence/full-text.ts";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { claimRows } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { fold } from "../identity/user-tenancy.ts";
import type {
  CachedMessage,
  ContainerState,
  HistoryFill,
  LiveFallback,
  IngestEvent,
  RecalledRoomMessage,
  RecallRoomMessagesInput,
  SurfaceCache,
  SurfaceKey,
  SurfaceSource,
} from "./types.ts";

export type {
  ActiveThread,
  CachedMessage,
  ContainerSummary,
  HistoryFill,
  IngestEvent,
  LiveFallback,
  ReadMessagesOpts,
  SearchOpts,
  SurfaceCache,
  SurfaceSource,
} from "./types.ts";

const DEFAULT_READ_LIMIT = 100;
const MAX_READ_LIMIT = 500;
const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_THREADS_LIMIT = 50;

function normalizeEvent(event: IngestEvent): IngestEvent {
  return JSON.parse(jsonbStringify(event)) as IngestEvent;
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(limit ?? fallback)));
}

const REVISION_SCAN_LIMIT = 500;

const DEFAULT_SURFACE = "slack";
const DEFAULT_ACCOUNT = "";

function keyOf(key: SurfaceKey | undefined): [string, string] {
  return [key?.surface ?? DEFAULT_SURFACE, key?.account ?? DEFAULT_ACCOUNT];
}

function isSlackRoomContainer(container: string): boolean {
  const prefix = container[0];
  return (
    container.length > 1 &&
    (prefix === "C" || prefix === "G") &&
    container.trim() === container &&
    !container.includes("\u0000") &&
    container.toWellFormed() === container
  );
}

function isValidPriorTs(ts: string): boolean {
  return ts.length > 0 && !ts.includes("\u0000") && ts.toWellFormed() === ts;
}

const MESSAGE_COLUMN_LIST = [
  "container",
  "ts",
  "sub",
  "subtype",
  "broadcast",
  "bot_id",
  "author_id",
  "author_name",
  "text",
  "mentions",
  "self",
  "bot",
  "mentions_self",
  "edited_at",
  "deleted",
  "deleted_at",
  "handled",
  "ambient_claimed",
  "memory_claimed",
  "created_at",
  "surface",
  "account",
] as const;
const MESSAGE_COLUMNS = MESSAGE_COLUMN_LIST.join(", ");
const ALIASED_MESSAGE_COLUMNS = MESSAGE_COLUMN_LIST.map((col) => `m.${col}`).join(", ");
const PASSIVE_MEMORY_PREDICATE = [
  "memory_claimed = FALSE",
  "deleted = FALSE",
  "handled = FALSE",
  "self = FALSE",
  "bot = FALSE",
  "bot_id IS NULL",
  "mentions_self = FALSE",
  "COALESCE(subtype, '') IN ('', 'file_share', 'thread_broadcast')",
  "length(btrim(text)) > 0",
].join(" AND ");

export function createPostgresSurfaceCache(
  connectionString: string,
  opts: { liveFallback?: LiveFallback; claimMemoryOnIngest?: boolean } = {},
): SurfaceCache {
  const orgId = configOrgId();
  const pg = createPgPool(connectionString);
  const { q, pool, close } = pg;

  const liveFallback = opts.liveFallback;
  const claimMemoryOnIngest = opts.claimMemoryOnIngest === true;

  async function recordHistoryFill(
    client: { query(sql: string, params?: unknown[]): Promise<unknown> },
    fill: HistoryFill,
    now: number,
  ): Promise<void> {
    const where = [orgId, ...keyOf(fill), fill.container];
    const extension = [...where, fill.thread ?? "", fill.boundaryTs ?? null, fill.complete, now, fill.from];
    if (fill.from && fill.thread) {
      await client.query(
        `UPDATE channel_history_fills SET
           boundary_ts = CASE WHEN $6::text::numeric > boundary_ts::numeric THEN $6::text ELSE boundary_ts END,
           complete = complete OR $7, filled_at = $8
         WHERE org_id = $1 AND surface = $2 AND account = $3 AND container = $4 AND thread = $5
           AND boundary_ts::numeric >= $9::text::numeric`,
        extension,
      );
      return;
    }
    if (fill.from) {
      await client.query(
        `UPDATE channel_history_fills SET
           boundary_ts = CASE WHEN $6::text::numeric < boundary_ts::numeric THEN $6::text ELSE boundary_ts END,
           complete = complete OR $7, filled_at = $8
         WHERE org_id = $1 AND surface = $2 AND account = $3 AND container = $4 AND thread = $5
           AND boundary_ts::numeric <= $9::text::numeric`,
        extension,
      );
      return;
    }
    if (fill.resetThreads)
      await client.query(
        "DELETE FROM channel_history_fills WHERE org_id = $1 AND surface = $2 AND account = $3 AND container = $4 AND thread <> ''",
        where,
      );
    await client.query(
      `INSERT INTO channel_history_fills(org_id, surface, account, container, thread, boundary_ts, complete, filled_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, org_id, surface, account, container, thread) DO UPDATE SET
         boundary_ts = EXCLUDED.boundary_ts, complete = EXCLUDED.complete, filled_at = EXCLUDED.filled_at`,
      [...where, fill.thread ?? "", fill.boundaryTs ?? null, fill.complete, now],
    );
  }

  function rowToMessage(r: Record<string, unknown>): CachedMessage {
    return {
      ...(r.surface !== DEFAULT_SURFACE ? { surface: r.surface as string } : {}),
      ...(r.account ? { account: r.account as string } : {}),
      container: r.container as string,
      ts: r.ts as string,
      ...(r.sub != null ? { sub: r.sub as string } : {}),
      ...(r.subtype != null ? { subtype: r.subtype as string } : {}),
      ...(r.broadcast ? { broadcast: true } : {}),
      ...(r.bot_id != null ? { botId: r.bot_id as string } : {}),
      ...(r.author_id != null ? { authorId: r.author_id as string } : {}),
      ...(r.author_name != null ? { authorName: r.author_name as string } : {}),
      text: (r.text as string) ?? "",
      ...(r.reply_count != null ? { replyCount: Number(r.reply_count) } : {}),
      ...(r.mentions != null ? { mentions: r.mentions as Record<string, string> } : {}),
      ...(r.self ? { self: true } : {}),
      ...(r.bot ? { bot: true } : {}),
      ...(r.mentions_self ? { mentionsSelf: true } : {}),
      ...(r.edited_at != null ? { editedAt: Number(r.edited_at) } : {}),
      ...(r.deleted ? { deleted: true } : {}),
      ...(r.deleted_at != null ? { deletedAt: Number(r.deleted_at) } : {}),
      ...(r.handled ? { handled: true } : {}),
      ...(r.ambient_claimed ? { ambientClaimed: true } : {}),
      ...(r.memory_claimed ? { memoryClaimed: true } : {}),
      ...(Array.isArray(r.files) && r.files.length ? { files: r.files as CachedMessage["files"] } : {}),
      createdAt: Number(r.created_at),
    };
  }

  return {
    async ingest(events, opts = {}) {
      const { rooms = [], backfill = false, fill } = opts;
      if (!events.length && !rooms.length && !fill) return { upserted: 0 };
      const now = Date.now();
      let upserted = 0;
      await withPgTransaction(await pool(), async (client) => {
        for (const room of rooms)
          await client.query(
            `INSERT INTO channel_state(org_id, container, updated_at, surface, account, source)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb)
             ON CONFLICT (tenant_id, org_id, surface, account, container) DO UPDATE SET source = EXCLUDED.source
             WHERE channel_state.source IS NULL OR channel_state.source->>'assistant' = $7`,
            [orgId, room.container, now, ...keyOf(undefined), JSON.stringify(room.source), room.left ?? null],
          );
        for (const event of events) {
          const e = normalizeEvent(event);
          if (!e.container || !e.ts) continue;
          const [surface, account] = keyOf(e);
          const res = await client.query(
            `INSERT INTO channel_messages(org_id, container, ts, sub, author_id, author_name, text, mentions, self, bot, mentions_self, edited_at, deleted, handled, created_at, deleted_at, broadcast, subtype, bot_id, raw, surface, account, ambient_claimed, memory_claimed)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($18::boolean, FALSE),$19,$20,$21::jsonb,$22,$23,$26::boolean,$24::boolean OR $25::boolean)
             ON CONFLICT (tenant_id, org_id, surface, account, container, ts) DO UPDATE SET
               sub = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) OR NOT $17 THEN channel_messages.sub ELSE EXCLUDED.sub END,
               subtype = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.subtype ELSE COALESCE(EXCLUDED.subtype, channel_messages.subtype) END,
               broadcast = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) OR $18::boolean IS NULL THEN channel_messages.broadcast ELSE EXCLUDED.broadcast END,
               bot_id = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.bot_id ELSE COALESCE(EXCLUDED.bot_id, channel_messages.bot_id) END,
               author_id = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.author_id ELSE COALESCE(EXCLUDED.author_id, channel_messages.author_id) END,
               author_name = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.author_name ELSE COALESCE(EXCLUDED.author_name, channel_messages.author_name) END,
               text = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.text ELSE EXCLUDED.text END,
               raw = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.raw ELSE EXCLUDED.raw END,
               mentions = CASE WHEN EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0) THEN channel_messages.mentions ELSE COALESCE(EXCLUDED.mentions, channel_messages.mentions) END,
               self = channel_messages.self OR (NOT (EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0)) AND EXCLUDED.self),
               bot = channel_messages.bot OR (NOT (EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0)) AND EXCLUDED.bot),
               mentions_self = channel_messages.mentions_self OR (NOT (EXCLUDED.deleted OR channel_messages.deleted OR COALESCE(EXCLUDED.edited_at, 0) < COALESCE(channel_messages.edited_at, 0)) AND EXCLUDED.mentions_self),
               edited_at = CASE WHEN channel_messages.deleted OR EXCLUDED.deleted THEN channel_messages.edited_at ELSE GREATEST(COALESCE(EXCLUDED.edited_at, 0), COALESCE(channel_messages.edited_at, 0)) END,
               deleted = channel_messages.deleted OR EXCLUDED.deleted,
               deleted_at = COALESCE(channel_messages.deleted_at, EXCLUDED.deleted_at),
               handled = CASE WHEN $25::boolean THEN channel_messages.handled ELSE channel_messages.handled OR EXCLUDED.handled END,
               ambient_claimed = CASE WHEN $25::boolean THEN channel_messages.ambient_claimed ELSE channel_messages.ambient_claimed OR EXCLUDED.ambient_claimed END,
               memory_claimed = CASE
                 WHEN $24::boolean THEN TRUE
                 WHEN $25::boolean THEN channel_messages.memory_claimed
                 WHEN COALESCE(EXCLUDED.edited_at, 0) > COALESCE(channel_messages.edited_at, 0)
                   AND EXCLUDED.text IS DISTINCT FROM channel_messages.text
                 THEN FALSE
                 ELSE channel_messages.memory_claimed
               END
             WHERE EXCLUDED.deleted
                OR COALESCE(EXCLUDED.edited_at, 0) >= COALESCE(channel_messages.edited_at, 0)
                OR (NOT $25::boolean AND (EXCLUDED.handled OR EXCLUDED.ambient_claimed))
             RETURNING NOT deleted AND COALESCE(edited_at, 0) = COALESCE($12::bigint, 0) AS content_accepted`,
            [
              orgId,
              e.container,
              e.ts,
              e.sub ?? null,
              e.authorId ?? null,
              e.authorName ?? null,
              e.text ?? "",
              e.mentions ? JSON.stringify(e.mentions) : null,
              e.self ?? false,
              e.bot ?? false,
              e.mentionsSelf ?? false,
              e.editedAt ?? null,
              e.deleted ?? false,
              e.handled ?? false,
              e.createdAt ?? now,
              e.deleted ? now : null,
              e.sub !== undefined,
              e.broadcast ?? null,
              e.subtype ?? null,
              e.botId ?? null,
              e.raw ? JSON.stringify(e.raw) : null,
              surface,
              account,
              claimMemoryOnIngest,
              backfill,
              e.ambientClaimed ?? false,
            ],
          );
          upserted += res.rowCount ?? 0;
          if (res.rows[0]?.content_accepted && e.files !== undefined) {
            await client.query(
              "DELETE FROM channel_files WHERE org_id = $1 AND container = $2 AND ts = $3 AND surface = $4 AND account = $5",
              [orgId, e.container, e.ts, surface, account],
            );
            for (const f of e.files) {
              if (!f.fileId) continue;
              await client.query(
                `INSERT INTO channel_files(org_id, container, ts, file_id, name, mimetype, created_at, title, size, surface, account)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
               ON CONFLICT (tenant_id, org_id, surface, account, container, ts, file_id) DO UPDATE SET name = EXCLUDED.name, mimetype = EXCLUDED.mimetype, title = EXCLUDED.title, size = EXCLUDED.size`,
                [
                  orgId,
                  e.container,
                  e.ts,
                  f.fileId,
                  f.name ?? null,
                  f.mimetype ?? null,
                  e.createdAt ?? now,
                  f.title ?? null,
                  f.size ?? null,
                  surface,
                  account,
                ],
              );
            }
          }
          await client.query(
            `INSERT INTO channel_state(org_id, container, last_ts, oldest_ts, name, kind, members, updated_at, surface, account, source)
             VALUES ($1,$2,$3,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb)
             ON CONFLICT (tenant_id, org_id, surface, account, container) DO UPDATE SET
               last_ts = GREATEST(channel_state.last_ts, EXCLUDED.last_ts),
               oldest_ts = CASE
                 WHEN channel_state.oldest_ts IS NULL OR EXCLUDED.oldest_ts::numeric < channel_state.oldest_ts::numeric
                 THEN EXCLUDED.oldest_ts ELSE channel_state.oldest_ts END,
               name = COALESCE(EXCLUDED.name, channel_state.name),
               kind = COALESCE(EXCLUDED.kind, channel_state.kind),
               members = CASE WHEN EXCLUDED.members = '[]'::jsonb THEN channel_state.members ELSE EXCLUDED.members END,
               source = COALESCE(channel_state.source, EXCLUDED.source),
               updated_at = EXCLUDED.updated_at`,
            [
              orgId,
              e.container,
              e.ts,
              e.containerName ?? null,
              e.kind ?? null,
              JSON.stringify(e.members ?? []),
              now,
              surface,
              account,
              e.source ? JSON.stringify(e.source) : null,
            ],
          );
        }
        if (fill) await recordHistoryFill(client, fill, now);
      });
      return { upserted };
    },

    async historyFill(tenant, container, thread, key) {
      const rows = await pg
        .forTenant(tenant)
        .q(
          "SELECT boundary_ts, complete FROM channel_history_fills WHERE tenant_id = $1 AND org_id = $2 AND surface = $3 AND account = $4 AND container = $5 AND thread = $6",
          [tenant.id, orgId, ...keyOf(key), container, thread ?? ""],
        );
      const r = rows[0];
      if (!r) return null;
      return {
        container,
        ...(thread ? { thread } : {}),
        ...(r.boundary_ts != null ? { boundaryTs: r.boundary_ts as string } : {}),
        complete: r.complete === true,
      };
    },

    async markHandled(container, ts, key) {
      await q(
        `INSERT INTO channel_messages(org_id, container, ts, created_at, handled, surface, account)
         VALUES ($1,$2,$3,$4,TRUE,$5,$6)
         ON CONFLICT (tenant_id, org_id, surface, account, container, ts) DO UPDATE SET handled = TRUE`,
        [orgId, container, ts, Date.now(), ...keyOf(key)],
      );
    },

    async claimForAmbient(container, timestamps, key) {
      if (!timestamps.length) return [];
      const rows = await q(
        `UPDATE channel_messages SET ambient_claimed = TRUE
          WHERE org_id = $1 AND container = $2 AND surface = $3 AND account = $4
            AND ts = ANY($5::text[]) AND NOT ambient_claimed
          RETURNING ts`,
        [orgId, container, ...keyOf(key), timestamps],
      );
      return rows.map((r) => r.ts as string);
    },

    async claimPassiveMemoryTenants() {
      return claimRows(pg, "claim_passive_memory_tenants", [orgId]);
    },

    async readPendingPassiveMemoryRooms(tenant, opts = {}) {
      const after = opts.after;
      const limit = opts.limit ?? DEFAULT_READ_LIMIT;
      const rows = await pg.forTenant(tenant).q(
        `WITH RECURSIVE pending_containers(surface, account, container, n) AS (
           (
             SELECT surface, account, container, 1
             FROM channel_messages
             WHERE tenant_id = $1 AND org_id = $2
               AND ${PASSIVE_MEMORY_PREDICATE}
               AND ($4::text IS NULL OR (surface, account, container) > ($4::text, $5::text, $6::text))
             ORDER BY surface ASC, account ASC, container ASC
             LIMIT 1
           )
           UNION ALL
           SELECT next_room.surface, next_room.account, next_room.container, p.n + 1
           FROM pending_containers p
           CROSS JOIN LATERAL (
             SELECT surface, account, container
             FROM channel_messages
             WHERE tenant_id = $1 AND org_id = $2
               AND ${PASSIVE_MEMORY_PREDICATE}
               AND (surface, account, container) > (p.surface, p.account, p.container)
             ORDER BY surface ASC, account ASC, container ASC
             LIMIT 1
           ) AS next_room
           WHERE p.n < $3
         )
         SELECT p.surface, p.account, p.container, latest.latest_at, s.kind
         FROM pending_containers p
         CROSS JOIN LATERAL (
           SELECT GREATEST(COALESCE(edited_at, 0), created_at) AS latest_at
           FROM channel_messages
           WHERE tenant_id = $1 AND org_id = $2
             AND surface = p.surface AND account = p.account AND container = p.container
             AND ${PASSIVE_MEMORY_PREDICATE}
           ORDER BY GREATEST(COALESCE(edited_at, 0), created_at) DESC
           LIMIT 1
         ) latest
         LEFT JOIN channel_state s
           ON s.tenant_id = $1 AND s.org_id = $2
          AND s.surface = p.surface AND s.account = p.account AND s.container = p.container
         ORDER BY p.surface ASC, p.account ASC, p.container ASC`,
        [tenant.id, orgId, limit, after?.surface ?? null, after?.account ?? null, after?.container ?? null],
      );
      return rows.map((r) => ({
        surface: r.surface as string,
        account: r.account as string,
        container: r.container as string,
        latestAt: Number(r.latest_at),
        ...(r.kind === "channel" || r.kind === "dm" || r.kind === "group"
          ? { kind: r.kind as "channel" | "dm" | "group" }
          : {}),
      }));
    },

    async readPendingPassiveMemoryMessages(tenant, rooms) {
      const grouped = new Map<string, CachedMessage[]>();
      if (!rooms.length) return grouped;
      const rows = await pg.forTenant(tenant).q(
        `SELECT r.surface AS batch_surface,
                r.account AS batch_account,
                r.container AS batch_container,
                ${ALIASED_MESSAGE_COLUMNS}
         FROM unnest($3::text[], $4::text[], $5::text[]) AS r(surface, account, container)
         CROSS JOIN LATERAL (
           SELECT ${MESSAGE_COLUMNS}
           FROM channel_messages
           WHERE tenant_id = $1 AND org_id = $2
             AND surface = r.surface AND account = r.account AND container = r.container
             AND ${PASSIVE_MEMORY_PREDICATE}
           ORDER BY ts ASC
           LIMIT $6
         ) m
         ORDER BY r.surface ASC, r.account ASC, r.container ASC, m.ts ASC`,
        [
          tenant.id,
          orgId,
          rooms.map((r) => r.surface),
          rooms.map((r) => r.account),
          rooms.map((r) => r.container),
          DEFAULT_SEARCH_LIMIT,
        ],
      );
      for (const r of rows) {
        const key = `${r.batch_surface as string}\0${r.batch_account as string}\0${r.batch_container as string}`;
        let list = grouped.get(key);
        if (!list) {
          list = [];
          grouped.set(key, list);
        }
        list.push(rowToMessage(r));
      }
      return grouped;
    },

    async claimPendingMemoryRooms(tenant, rooms) {
      if (!rooms.length) return;
      await pg.forTenant(tenant).q(
        `WITH batch AS (
           SELECT r.surface, r.account, r.container, m.ts
           FROM unnest($3::text[], $4::text[], $5::text[]) AS r(surface, account, container)
           CROSS JOIN LATERAL (
             SELECT ts
             FROM channel_messages
             WHERE tenant_id = $1 AND org_id = $2
               AND surface = r.surface AND account = r.account AND container = r.container
               AND ${PASSIVE_MEMORY_PREDICATE}
             ORDER BY ts ASC
             LIMIT $6
           ) m
         )
         UPDATE channel_messages m
         SET memory_claimed = TRUE
         FROM batch b
         WHERE m.tenant_id = $1 AND m.org_id = $2
           AND m.surface = b.surface
           AND m.account = b.account
           AND m.container = b.container
           AND m.ts = b.ts`,
        [
          tenant.id,
          orgId,
          rooms.map((r) => r.surface),
          rooms.map((r) => r.account),
          rooms.map((r) => r.container),
          DEFAULT_SEARCH_LIMIT,
        ],
      );
    },

    async claimMemoryBatch(tenant, targets, opts = {}) {
      if (!targets.length) return [];
      const query = opts.client
        ? async (sql: string, params: unknown[]) => (await opts.client!.query(sql, params)).rows
        : pg.forTenant(tenant).q;
      const rows = await query(
        `WITH requested AS (
           SELECT DISTINCT surface, account, container, ts, edited_at
           FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[])
             AS target(surface, account, container, ts, edited_at)
         ),
         matched AS (
           SELECT m.surface, m.account, m.container, m.ts
           FROM channel_messages m
           JOIN requested r
             ON m.tenant_id = $1 AND m.org_id = $2
            AND m.surface = r.surface AND m.account = r.account
            AND m.container = r.container AND m.ts = r.ts
           WHERE ${PASSIVE_MEMORY_PREDICATE}
             AND COALESCE(m.edited_at, 0) = r.edited_at
           ORDER BY m.surface ASC, m.account ASC, m.container ASC, m.ts ASC
           FOR UPDATE OF m
         )
         UPDATE channel_messages m
         SET memory_claimed = TRUE
         FROM matched
         WHERE m.tenant_id = $1 AND m.org_id = $2
           AND m.surface = matched.surface
           AND m.account = matched.account
           AND m.container = matched.container
           AND m.ts = matched.ts
           AND (NOT $8::boolean OR (SELECT count(*) FROM matched) = (SELECT count(*) FROM requested))
         RETURNING m.ts`,
        [
          tenant.id,
          orgId,
          targets.map((t) => t.surface),
          targets.map((t) => t.account),
          targets.map((t) => t.container),
          targets.map((t) => t.ts),
          targets.map((t) => t.editedAt ?? 0),
          opts.allOrNothing === true,
        ],
      );
      return rows.map((r) => r.ts as string);
    },

    async readMessages(container, opts = {}) {
      const limit = clampLimit(opts.limit, DEFAULT_READ_LIMIT);
      const conds = ["org_id = $1", "container = $2", "surface = $3", "account = $4"];
      const args: unknown[] = [orgId, container, ...keyOf(opts)];
      if (opts.at) {
        args.push(opts.at);
        conds.push(`ts = $${args.length}`);
      }
      if (opts.timestamps !== undefined) {
        if (opts.timestamps.length > MAX_READ_LIMIT) throw new RangeError("At most 500 message timestamps are allowed");
        if (!opts.timestamps.length) return [];
        args.push(opts.timestamps);
        conds.push(`ts = ANY($${args.length}::text[])`);
      }
      if (opts.tsSuffix !== undefined) {
        if (!opts.tsSuffix) throw new RangeError("tsSuffix must not be empty");
        args.push(opts.tsSuffix);
        conds.push(`right(ts, char_length($${args.length}::text)) = $${args.length}`);
      }
      if (opts.channelHistory) conds.push("(sub IS NULL OR broadcast = TRUE)");
      if (opts.sub === null) conds.push("sub IS NULL");
      else if (opts.sub !== undefined) {
        args.push(opts.sub);
        conds.push(`sub = $${args.length}`);
      }
      if (opts.after) {
        args.push(opts.after);
        conds.push(`ts > $${args.length}`);
      }
      if (opts.before) {
        args.push(opts.before);
        conds.push(`ts < $${args.length}`);
      }
      if (!opts.includeDeleted) conds.push("deleted = FALSE");
      if (opts.self !== undefined) {
        args.push(opts.self);
        conds.push(`self = $${args.length}`);
      }
      if (opts.engaged) conds.push("(self OR mentions_self)");
      args.push(limit);
      const rows = await q(
        `SELECT ${MESSAGE_COLUMNS}, (SELECT COUNT(*) FROM channel_messages replies WHERE replies.org_id = channel_messages.org_id AND replies.surface = channel_messages.surface AND replies.account = channel_messages.account AND replies.container = channel_messages.container AND replies.sub = channel_messages.ts AND replies.ts <> channel_messages.ts AND replies.deleted = FALSE) AS reply_count, (SELECT json_agg(json_build_object('fileId', f.file_id, 'name', f.name, 'mimetype', f.mimetype, 'title', f.title, 'size', f.size)) FROM channel_files f WHERE f.org_id = channel_messages.org_id AND f.surface = channel_messages.surface AND f.account = channel_messages.account AND f.container = channel_messages.container AND f.ts = channel_messages.ts) AS files FROM channel_messages WHERE ${conds.join(" AND ")} ORDER BY ts ${opts.oldestFirst ? "ASC" : "DESC"} LIMIT $${args.length}`,
        args,
      );
      const hit = rows.map(rowToMessage);
      if (!opts.oldestFirst) hit.reverse();
      if (hit.length === 0 && liveFallback && !opts.noFallback && !opts.before) {
        const live = await liveFallback(container, opts);
        if (live) return live;
      }
      return hit;
    },

    async revisedSince(container, since, opts = {}) {
      const conds = [
        "org_id = $1",
        "container = $2",
        "((edited_at > 0 AND edited_at >= $3) OR (deleted_at > 0 AND deleted_at >= $3))",
        "surface = $4",
        "account = $5",
      ];
      const args: unknown[] = [orgId, container, since, ...keyOf(opts)];
      if (opts.thread) {
        args.push(opts.thread);
        conds.push(`(sub = $${args.length} OR ts = $${args.length})`);
      }
      args.push(REVISION_SCAN_LIMIT);
      const rows = await q(
        `SELECT ${MESSAGE_COLUMNS} FROM channel_messages WHERE ${conds.join(" AND ")}
          ORDER BY GREATEST(COALESCE(edited_at, 0), COALESCE(deleted_at, 0)) DESC, ts DESC LIMIT $${args.length}`,
        args,
      );
      return rows.map(rowToMessage);
    },

    async search(queryText, opts = {}) {
      const term = queryText.trim();
      if (!term) return [];
      const limit = clampLimit(opts.limit, DEFAULT_SEARCH_LIMIT);
      const conds = [
        "m.org_id = $1",
        "m.deleted = FALSE",
        "m.tsv @@ plainto_tsquery('english', $2)",
        "m.surface = $3",
        "m.account = $4",
      ];
      const args: unknown[] = [orgId, term, ...keyOf(opts)];
      if (opts.container) {
        args.push(opts.container);
        conds.push(`m.container = $${args.length}`);
      }
      let join = "";
      if (opts.visibility) {
        const { channels, groups, dmMemberRosters } = opts.visibility;
        const dmRosters = dmMemberRosters?.length ? dmMemberRosters : undefined;
        if (!channels.length && !groups.length && !dmRosters) return [];
        join =
          " JOIN channel_state s ON s.tenant_id = m.tenant_id AND s.org_id = m.org_id AND s.surface = m.surface AND s.account = m.account AND s.container = m.container";
        const visible: string[] = [];
        if (channels.length) {
          args.push([...channels]);
          visible.push(`((s.kind IS NULL OR s.kind = 'channel') AND m.container = ANY($${args.length}::text[]))`);
        }
        if (groups.length) {
          args.push([...groups]);
          visible.push(`(s.kind = 'group' AND m.container = ANY($${args.length}::text[]))`);
        }
        if (dmRosters) {
          args.push(JSON.stringify(dmRosters));
          visible.push(
            `(s.kind = 'dm' AND jsonb_typeof(s.members) = 'array' AND NOT EXISTS (` +
              `SELECT 1 FROM jsonb_array_elements($${args.length}::jsonb) AS req ` +
              `WHERE NOT EXISTS (` +
              `SELECT 1 FROM jsonb_array_elements_text(s.members) AS elem ` +
              `WHERE (${fold("elem")}) IN (SELECT jsonb_array_elements_text(req))` +
              `)))`,
          );
        }
        conds.push(`(${visible.join(" OR ")})`);
      }
      args.push(limit);
      const rows = await q(
        `SELECT ${ALIASED_MESSAGE_COLUMNS} FROM channel_messages m${join} WHERE ${conds.join(" AND ")}
         ORDER BY ts_rank(m.tsv, plainto_tsquery('english', $2)) DESC, m.ts DESC LIMIT $${args.length}`,
        args,
      );
      return rows.map(rowToMessage);
    },

    async recallRoomMessages(tenant: Tenant, input: RecallRoomMessagesInput): Promise<RecalledRoomMessage[]> {
      const containers = [...new Set(input.containers.filter(isSlackRoomContainer))];
      if (!containers.length) return [];
      const limit = Number.isFinite(input.limit) ? Math.max(0, Math.min(MAX_READ_LIMIT, Math.floor(input.limit))) : 0;
      const allowed = new Set(containers);
      const priorByKey = new Map<string, { container: string; ts: string }>();
      for (const ref of input.prior) {
        if (!allowed.has(ref.container) || !isValidPriorTs(ref.ts)) continue;
        priorByKey.set(`${ref.container}\u0000${ref.ts}`, { container: ref.container, ts: ref.ts });
      }
      const priorContainers = [...priorByKey.values()].map((r) => r.container);
      const priorTimestamps = [...priorByKey.values()].map((r) => r.ts);
      const queryText = pgTextSafe(input.query.replaceAll("\u0000", " ")).trim();
      const searchActive = limit > 0 && queryText.length > 0;
      if (!searchActive && !priorContainers.length) return [];
      const rows = await pg.forTenant(tenant).q(
        `WITH search_query AS MATERIALIZED (
           SELECT ${ftsAnyWordSql("$6")} AS tsq
         ),
         eligible AS NOT MATERIALIZED (
           SELECT m.container, m.ts, m.text, m.tsv, m.created_at
           FROM channel_messages m
           LEFT JOIN channel_state s
             ON s.tenant_id = m.tenant_id
            AND s.org_id = m.org_id
            AND s.surface = m.surface
            AND s.account = m.account
            AND s.container = m.container
           WHERE m.tenant_id = $1::uuid
             AND m.org_id = $2
             AND m.surface = $3
             AND m.account = $4
             AND m.container = ANY($5::text[])
             AND m.deleted = FALSE
             AND (s.kind IS NULL OR s.kind IN ('channel', 'group'))
         ),
         hits AS (
           SELECT
             e.container,
             e.ts,
             e.text,
             ts_rank(e.tsv, (SELECT tsq FROM search_query)) AS rank,
             e.created_at
           FROM eligible e
           WHERE (SELECT tsq FROM search_query) IS NOT NULL
             AND e.tsv @@ (SELECT tsq FROM search_query)
           ORDER BY rank DESC, e.created_at DESC, e.ts DESC, e.container ASC
           LIMIT $9
         ),
         prior_only AS (
           SELECT e.container, e.ts, e.text, e.created_at
           FROM unnest($7::text[], $8::text[]) AS p(container, ts)
           JOIN eligible e
             ON e.container = p.container
            AND e.ts = p.ts
           WHERE NOT EXISTS (
             SELECT 1 FROM hits h
             WHERE h.container = e.container AND h.ts = e.ts
           )
         )
         SELECT container, ts, text, matched
         FROM (
           SELECT container, ts, text, TRUE AS matched, rank, created_at FROM hits
           UNION ALL
           SELECT container, ts, text, FALSE AS matched, 0::real AS rank, created_at FROM prior_only
         ) combined
         ORDER BY matched DESC, rank DESC, created_at DESC, ts DESC, container ASC`,
        [
          tenant.id,
          orgId,
          DEFAULT_SURFACE,
          DEFAULT_ACCOUNT,
          containers,
          searchActive ? queryText : "",
          priorContainers,
          priorTimestamps,
          limit,
        ],
      );
      return rows.map((r) => ({
        container: r.container as string,
        ts: r.ts as string,
        text: (r.text as string) ?? "",
        matched: r.matched === true,
      }));
    },

    async activeThreads(o = {}) {
      const limit = clampLimit(o.limit, DEFAULT_THREADS_LIMIT);
      const conds = ["org_id = $1", "sub IS NOT NULL", "deleted = FALSE", "surface = $2", "account = $3"];
      const args: unknown[] = [orgId, ...keyOf(o)];
      if (o.container) {
        args.push(o.container);
        conds.push(`container = $${args.length}`);
      }
      args.push(limit);
      const rows = await q(
        `SELECT container, sub, MAX(ts) AS last_ts, COUNT(*) AS message_count, MAX(created_at) AS last_activity_at
           FROM channel_messages WHERE ${conds.join(" AND ")}
          GROUP BY container, sub
          ORDER BY last_activity_at DESC LIMIT $${args.length}`,
        args,
      );
      return rows.map((r) => ({
        container: r.container as string,
        sub: r.sub as string,
        lastTs: r.last_ts as string,
        messageCount: Number(r.message_count),
        lastActivityAt: Number(r.last_activity_at),
      }));
    },

    async members(container, key) {
      const rows = await q(
        "SELECT members FROM channel_state WHERE org_id = $1 AND container = $2 AND surface = $3 AND account = $4",
        [orgId, container, ...keyOf(key)],
      );
      const raw = rows[0]?.members;
      if (Array.isArray(raw)) return raw as string[];
      if (typeof raw === "string") return JSON.parse(raw) as string[];
      return [];
    },

    async isMember(container, principalId, key) {
      const rows = await q(
        "SELECT 1 FROM channel_state WHERE org_id = $1 AND container = $2 AND members ? $3 AND surface = $4 AND account = $5",
        [orgId, container, principalId, ...keyOf(key)],
      );
      return rows.length > 0;
    },

    async containerState(container, key) {
      const rows = await q(
        "SELECT * FROM channel_state WHERE org_id = $1 AND container = $2 AND surface = $3 AND account = $4",
        [orgId, container, ...keyOf(key)],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        container: r.container as string,
        ...(r.last_ts != null ? { lastTs: r.last_ts as string } : {}),
        ...(r.oldest_ts != null ? { oldestTs: r.oldest_ts as string } : {}),
        ...(r.name != null ? { name: r.name as string } : {}),
        ...(r.kind != null ? { kind: r.kind as ContainerState["kind"] } : {}),
        ...(r.source != null ? { source: r.source as SurfaceSource } : {}),
        updatedAt: Number(r.updated_at),
      };
    },

    async bots(container, key) {
      const scope =
        "org_id = $1 AND container = $2 AND surface = $3 AND account = $4 AND bot AND NOT self AND COALESCE(bot_id, author_id)";
      const rows = await q(
        `WITH RECURSIVE ids AS (
           (SELECT COALESCE(bot_id, author_id) AS id FROM channel_messages WHERE ${scope} IS NOT NULL ORDER BY 1 LIMIT 1)
           UNION ALL
           SELECT (SELECT COALESCE(bot_id, author_id) FROM channel_messages WHERE ${scope} > ids.id ORDER BY 1 LIMIT 1)
             FROM ids WHERE ids.id IS NOT NULL
         )
         SELECT ids.id, latest.author_name FROM ids
         CROSS JOIN LATERAL (
           SELECT author_name, ts FROM channel_messages WHERE ${scope} = ids.id ORDER BY ts DESC LIMIT 1
         ) latest
         ORDER BY latest.ts DESC`,
        [orgId, container, ...keyOf(key)],
      );
      return rows.map((r) => ({ id: r.id as string, ...(r.author_name ? { name: r.author_name as string } : {}) }));
    },

    async listContainers(opts = {}) {
      const limit = clampLimit(opts.limit, MAX_READ_LIMIT);
      const rows = await q(
        `SELECT s.*, COALESCE(m.n, 0) AS message_count
           FROM channel_state s
           LEFT JOIN (SELECT container, COUNT(*)::int AS n FROM channel_messages
                       WHERE org_id = $1 AND deleted = FALSE AND surface = $3 AND account = $4 GROUP BY container) m
             ON m.container = s.container
          WHERE s.org_id = $1 AND s.surface = $3 AND s.account = $4
          ORDER BY s.updated_at DESC
          LIMIT $2`,
        [orgId, limit, ...keyOf(opts)],
      );
      return rows.map((r) => {
        let members: string[] = [];
        if (Array.isArray(r.members)) members = r.members as string[];
        else if (typeof r.members === "string") members = JSON.parse(r.members) as string[];
        return {
          container: r.container as string,
          ...(r.last_ts != null ? { lastTs: r.last_ts as string } : {}),
          ...(r.oldest_ts != null ? { oldestTs: r.oldest_ts as string } : {}),
          ...(r.name != null ? { name: r.name as string } : {}),
          ...(r.kind != null ? { kind: r.kind as ContainerState["kind"] } : {}),
          members,
          messageCount: Number(r.message_count),
          updatedAt: Number(r.updated_at),
        };
      });
    },

    close,
  };
}
