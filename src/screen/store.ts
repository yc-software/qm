import { randomUUID } from "node:crypto";
import { createPgPool } from "../persistence/pg-pool.ts";
import { likeContains } from "../persistence/like.ts";
import type { Tenant } from "../tenants/context.ts";
import { tenantTables } from "../tenants/migrations.ts";
import type { ScopeId } from "../types.ts";

export interface ScreenEventInput {
  id?: string;
  capturedAt: number;
  appName: string;
  bundleId?: string | null;
  windowTitle?: string | null;
  browserUrl?: string | null;
  textContent: string;
  source?: string;
  contentHash: string;
}

export interface ScreenEvent {
  id: string;
  scopeId: ScopeId;
  capturedAt: number;
  appName: string;
  bundleId: string | null;
  windowTitle: string | null;
  browserUrl: string | null;
  textContent: string;
  source: string;
  contentHash: string;
  createdAt: number;
}

export interface ScreenQuery {
  query?: string;
  app?: string;
  since?: number;
  until?: number;
  limit?: number;
}

export interface ScreenEventStore {
  ingest(tenant: Tenant, scopeId: ScopeId, events: readonly ScreenEventInput[]): Promise<number>;
  search(tenant: Tenant, scopeId: ScopeId, query: ScreenQuery): Promise<ScreenEvent[]>;
  timeline(tenant: Tenant, scopeId: ScopeId, query: Omit<ScreenQuery, "query">): Promise<ScreenEvent[]>;
  clear(tenant: Tenant, scopeId: ScopeId, since?: number): Promise<number>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS screen_events(
    id           TEXT   PRIMARY KEY,
    scope_id     TEXT   NOT NULL,
    captured_at  BIGINT NOT NULL,
    app_name     TEXT   NOT NULL,
    bundle_id    TEXT,
    window_title TEXT,
    browser_url  TEXT,
    text_content TEXT   NOT NULL,
    source       TEXT   NOT NULL DEFAULT 'a11y',
    content_hash TEXT   NOT NULL,
    created_at   BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS screen_events_scope_time ON screen_events (scope_id, captured_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS screen_events_dedupe ON screen_events (scope_id, content_hash, captured_at)`,
  `CREATE INDEX IF NOT EXISTS screen_events_fts ON screen_events USING GIN (
    to_tsvector('english', coalesce(app_name, '') || ' ' || coalesce(window_title, '') || ' ' || coalesce(browser_url, '') || ' ' || coalesce(text_content, ''))
  )`,
];

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;
const MAX_TEXT_CHARS = 32_000;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
}

function toEvent(row: Record<string, unknown>): ScreenEvent {
  return {
    id: row.id as string,
    scopeId: row.scope_id as ScopeId,
    capturedAt: Number(row.captured_at),
    appName: row.app_name as string,
    bundleId: (row.bundle_id as string | null) ?? null,
    windowTitle: (row.window_title as string | null) ?? null,
    browserUrl: (row.browser_url as string | null) ?? null,
    textContent: row.text_content as string,
    source: row.source as string,
    contentHash: row.content_hash as string,
    createdAt: Number(row.created_at),
  };
}

export function createPostgresScreenEventStore(connectionString: string): ScreenEventStore {
  const pg = createPgPool(connectionString, [
    { id: "screen_events/0001", statements: SCHEMA },
    ...tenantTables("screen_events/0002-tenants", [{ table: "screen_events", primaryKey: "id" }]),
    {
      id: "screen_events/0003-tenant-indexes",
      statements: [
        `DROP INDEX IF EXISTS screen_events_scope_time`,
        `DROP INDEX IF EXISTS screen_events_dedupe`,
        `CREATE INDEX IF NOT EXISTS screen_events_tenant_scope_time ON screen_events (tenant_id, scope_id, captured_at DESC)`,
        `CREATE UNIQUE INDEX IF NOT EXISTS screen_events_tenant_dedupe ON screen_events (tenant_id, scope_id, content_hash, captured_at)`,
      ],
    },
  ]);

  return {
    async ingest(tenant, scopeId, events) {
      if (events.length === 0) return 0;
      const now = Date.now();
      let inserted = 0;
      await pg.forTenant(tenant).transaction(async (db) => {
        for (const event of events) {
          const text = event.textContent.slice(0, MAX_TEXT_CHARS);
          const result = await db.query(
            `INSERT INTO screen_events (
              tenant_id, id, scope_id, captured_at, app_name, bundle_id, window_title, browser_url, text_content, source, content_hash, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            ON CONFLICT (tenant_id, scope_id, content_hash, captured_at) DO NOTHING`,
            [
              tenant.id,
              event.id || randomUUID(),
              scopeId,
              Math.floor(event.capturedAt),
              event.appName,
              event.bundleId ?? null,
              event.windowTitle ?? null,
              event.browserUrl ?? null,
              text,
              event.source ?? "a11y",
              event.contentHash,
              now,
            ],
          );
          inserted += result.rowCount ?? 0;
        }
      });
      return inserted;
    },

    async search(tenant, scopeId, query) {
      const clauses = ["tenant_id = $1", "scope_id = $2"];
      const params: unknown[] = [tenant.id, scopeId];
      if (query.app?.trim()) {
        params.push(likeContains(query.app.trim()));
        clauses.push(
          `(app_name ILIKE $${params.length} ESCAPE '\\' OR coalesce(bundle_id, '') ILIKE $${params.length} ESCAPE '\\')`,
        );
      }
      if (query.since !== undefined && Number.isFinite(query.since)) {
        params.push(Math.floor(query.since));
        clauses.push(`captured_at >= $${params.length}`);
      }
      if (query.until !== undefined && Number.isFinite(query.until)) {
        params.push(Math.floor(query.until));
        clauses.push(`captured_at <= $${params.length}`);
      }
      const term = query.query?.trim();
      if (term) {
        params.push(term);
        const ftsParam = params.length;
        params.push(likeContains(term));
        const likeParam = params.length;
        clauses.push(
          `(to_tsvector('english', coalesce(app_name, '') || ' ' || coalesce(window_title, '') || ' ' || coalesce(browser_url, '') || ' ' || coalesce(text_content, '')) @@ websearch_to_tsquery('english', $${ftsParam}) OR text_content ILIKE $${likeParam} ESCAPE '\\' OR coalesce(window_title, '') ILIKE $${likeParam} ESCAPE '\\' OR coalesce(browser_url, '') ILIKE $${likeParam} ESCAPE '\\')`,
        );
      }
      params.push(clampLimit(query.limit));
      const rows = await pg
        .forTenant(tenant)
        .q(
          `SELECT * FROM screen_events WHERE ${clauses.join(" AND ")} ORDER BY captured_at DESC LIMIT $${params.length}`,
          params,
        );
      return rows.map(toEvent);
    },

    async timeline(tenant, scopeId, query) {
      return this.search(tenant, scopeId, query);
    },

    async clear(tenant, scopeId, since) {
      if (since !== undefined && Number.isFinite(since)) {
        const rows = await pg
          .forTenant(tenant)
          .q(`DELETE FROM screen_events WHERE tenant_id = $1 AND scope_id = $2 AND captured_at >= $3 RETURNING id`, [
            tenant.id,
            scopeId,
            Math.floor(since),
          ]);
        return rows.length;
      }
      const rows = await pg
        .forTenant(tenant)
        .q(`DELETE FROM screen_events WHERE tenant_id = $1 AND scope_id = $2 RETURNING id`, [tenant.id, scopeId]);
      return rows.length;
    },
  };
}
