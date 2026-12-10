import type { PoolClient } from "pg";
import type { ScopeId } from "../types.ts";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { MemoryPageRefused } from "./facts.ts";
import { createNotebookMemory, type FactStore, type FactStoreTx, type MemoryService } from "./memory-service.ts";
import { notebookPages, type MemoryPage, type PageKind } from "./pages.ts";
import { factFromRow, queryRoomNotes } from "./room-notes-sql.ts";

type Row = Record<string, unknown>;

function page(row: Row): MemoryPage {
  return {
    id: String(row.id),
    kind: row.kind as PageKind,
    title: String(row.title),
    summary: String(row.summary),
    updatedAt: Number(row.updated_at),
  };
}

const titleTaken = (title: string | undefined) => (error: unknown) => {
  if ((error as { constraint?: unknown }).constraint !== "memory_pages_live_title") throw error;
  throw new MemoryPageRefused(`A memory page titled "${title}" already exists. Nothing was changed.`, { cause: error });
};

const FACT = "id, text, sensitivity, sources, source_unknown, author, session_id, page_id, created_at, updated_at";
const LIVE = `SELECT ${FACT} FROM memory_facts WHERE scope_id = $1 AND deleted_at IS NULL ORDER BY id`;

const PAGE = "id, kind, title, summary, updated_at";

const PAGES = `SELECT ${PAGE}
  FROM memory_pages WHERE tenant_id = qm_bound_tenant() AND scope_id = $1 AND deleted_at IS NULL ORDER BY id`;

const VACATE_PAGES_OF = `UPDATE memory_pages SET summary = '', updated_at = $3
  WHERE tenant_id = qm_bound_tenant() AND scope_id = $1 AND deleted_at IS NULL AND id IN (
    SELECT page_id FROM memory_facts WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL)
  RETURNING id`;

export function createPostgresMemoryService(connectionString: string): MemoryService {
  const pg = createPgPool(connectionString);
  const { q, pool } = pg;

  function tx(client: PoolClient, scopeId: ScopeId): FactStoreTx {
    const vacated = new Set<string>();
    const vacate = async (ids: readonly string[], at: number) => {
      const { rows } = await client.query(VACATE_PAGES_OF, [scopeId, ids, at]);
      for (const row of rows) vacated.add(String((row as Row).id));
    };
    return {
      client,
      vacated,
      list: async () => (await client.query(LIVE, [scopeId])).rows.map(factFromRow),
      async insert(f) {
        const { rows } = await client.query(
          `INSERT INTO memory_facts(scope_id, text, sensitivity, sources, source_unknown, author, session_id, page_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [
            scopeId,
            f.text,
            f.sensitivity,
            f.sources,
            f.sourceUnknown,
            f.author ?? null,
            f.sessionId ?? null,
            f.pageId ?? null,
            f.createdAt,
            f.updatedAt,
          ],
        );
        const id = String((rows[0] as Row).id);
        if (f.pageId) await vacate([id], f.updatedAt);
        return id;
      },
      async update(id, patch, at) {
        if (patch.text !== undefined) await vacate([id], at);
        await client.query(
          `UPDATE memory_facts SET text = COALESCE($3, text), sensitivity = COALESCE($4, sensitivity),
             sources = COALESCE($5, sources), source_unknown = COALESCE($6, source_unknown), updated_at = $7
           WHERE scope_id = $1 AND id = $2`,
          [
            scopeId,
            id,
            patch.text ?? null,
            patch.sensitivity ?? null,
            patch.sources ?? null,
            patch.sourceUnknown ?? null,
            at,
          ],
        );
      },
      async remove(ids, at) {
        await vacate(ids, at);
        await client.query(
          "UPDATE memory_facts SET deleted_at = $3 WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL",
          [scopeId, ids, at],
        );
      },
      async restore(ids, at) {
        const { rows } = await client.query(
          `UPDATE memory_facts f SET deleted_at = NULL, page_id = (
             SELECT p.id FROM memory_pages p
             WHERE p.tenant_id = f.tenant_id AND p.scope_id = f.scope_id AND p.id = f.page_id AND p.deleted_at IS NULL)
           WHERE f.tenant_id = qm_bound_tenant() AND f.scope_id = $1 AND f.id = ANY($2::bigint[])
             AND f.deleted_at IS NOT NULL
           RETURNING ${FACT}`,
          [scopeId, ids],
        );
        await vacate(ids, at);
        return rows.map(factFromRow);
      },
      async file(ids, pageId, at) {
        await vacate(ids, at);
        await client.query(
          "UPDATE memory_facts SET page_id = $3 WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL",
          [scopeId, ids, pageId ?? null],
        );
        await vacate(ids, at);
      },
      pages: async () => (await client.query(PAGES, [scopeId])).rows.map(page),
      async insertPage(p, at) {
        const { rows } = await client
          .query(
            `INSERT INTO memory_pages(scope_id, kind, title, summary, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
            [scopeId, p.kind, p.title, p.summary, at],
          )
          .catch(titleTaken(p.title));
        return String((rows[0] as Row).id);
      },
      async updatePage(id, patch, at) {
        await client
          .query(
            `UPDATE memory_pages SET kind = COALESCE($3, kind), title = COALESCE($4, title),
               summary = COALESCE($5, summary), updated_at = $6
             WHERE tenant_id = qm_bound_tenant() AND scope_id = $1 AND id = $2 AND deleted_at IS NULL`,
            [scopeId, id, patch.kind ?? null, patch.title ?? null, patch.summary ?? null, at],
          )
          .catch(titleTaken(patch.title));
      },
      async dropEmptyPages(ids, at) {
        const { rows } = await client.query(
          `UPDATE memory_pages p SET deleted_at = $3, summary = ''
           WHERE p.tenant_id = qm_bound_tenant() AND p.scope_id = $1 AND p.id = ANY($2::bigint[])
             AND p.deleted_at IS NULL AND NOT EXISTS (
               SELECT 1 FROM memory_facts f WHERE f.scope_id = p.scope_id AND f.page_id = p.id AND f.deleted_at IS NULL)
           RETURNING id`,
          [scopeId, ids, at],
        );
        return rows.map((row: Row) => String(row.id));
      },
    };
  }

  const read = async <T>(sql: string, scopeId: ScopeId, row: (found: Row) => T): Promise<T[]> =>
    (await q(sql, [scopeId])).map(row);
  const store: FactStore = {
    list: (scopeId) => read(LIVE, scopeId, factFromRow),
    pages: (scopeId) => read(PAGES, scopeId, page),
    transact: async (scopeId, fn) =>
      withPgTransaction(await pool(), async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('memory'), hashtext($1))", [scopeId]);
        return fn(tx(client, scopeId));
      }),
    async metadata() {
      const rows = await q(
        `SELECT scope_id, sum(octet_length(text)) AS bytes, max(updated_at) AS at
           FROM memory_facts WHERE deleted_at IS NULL GROUP BY scope_id`,
      );
      return new Map(
        rows.map((r) => [r.scope_id as ScopeId, { bytes: Number(r.bytes ?? 0), updatedAt: Number(r.at) }] as const),
      );
    },
  };
  return {
    ...createNotebookMemory(store),
    ...notebookPages(store),
    roomNotes: (input) => queryRoomNotes(pg.forTenant(input.tenant).q, input),
  };
}
