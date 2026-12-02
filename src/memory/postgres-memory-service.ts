import type { PoolClient } from "pg";
import type { ScopeId } from "../types.ts";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { createNotebookMemory, type FactStore, type FactStoreTx, type MemoryService } from "./memory-service.ts";
import { isMemorySensitivity, type MemoryFact } from "./facts.ts";
import { notebookPages, type MemoryPage, type PageKind } from "./pages.ts";

type Row = Record<string, unknown>;

function fact(row: Row): MemoryFact {
  const sensitivity = row.sensitivity;
  return {
    id: String(row.id),
    text: String(row.text),
    sensitivity: isMemorySensitivity(sensitivity) ? sensitivity : "unknown",
    sources: (row.sources as string[] | null) ?? [],
    sourceUnknown: row.source_unknown === true,
    ...(row.author ? { author: String(row.author) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    ...(row.page_id ? { pageId: String(row.page_id) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function page(row: Row): MemoryPage {
  return {
    id: String(row.id),
    kind: row.kind as PageKind,
    title: String(row.title),
    summary: String(row.summary),
    updatedAt: Number(row.updated_at),
  };
}

const LIVE = `SELECT id, text, sensitivity, sources, source_unknown, author, session_id, page_id, created_at, updated_at
  FROM memory_facts WHERE scope_id = $1 AND deleted_at IS NULL ORDER BY id`;

const PAGES = `SELECT id, kind, title, summary, updated_at
  FROM memory_pages WHERE scope_id = $1 AND deleted_at IS NULL ORDER BY id`;

const TOUCH_PAGES_OF = `UPDATE memory_pages SET updated_at = $3 WHERE scope_id = $1 AND deleted_at IS NULL
  AND id IN (SELECT page_id FROM memory_facts WHERE scope_id = $1 AND id = ANY($2::bigint[]))`;

export function createPostgresMemoryService(connectionString: string): MemoryService {
  const { q, pool } = createPgPool(connectionString);

  function tx(client: PoolClient, scopeId: ScopeId): FactStoreTx {
    return {
      list: async () => (await client.query(LIVE, [scopeId])).rows.map(fact),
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
        return String((rows[0] as Row).id);
      },
      async update(id, patch, at) {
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
        await client.query(TOUCH_PAGES_OF, [scopeId, ids, at]);
        await client.query(
          "UPDATE memory_facts SET deleted_at = $3 WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL",
          [scopeId, ids, at],
        );
      },
      async restore(ids, at) {
        await client.query(
          `UPDATE memory_facts f SET deleted_at = NULL, page_id = (
             SELECT p.id FROM memory_pages p WHERE p.scope_id = f.scope_id AND p.id = f.page_id AND p.deleted_at IS NULL)
           WHERE f.scope_id = $1 AND f.id = ANY($2::bigint[])`,
          [scopeId, ids],
        );
        await client.query(TOUCH_PAGES_OF, [scopeId, ids, at]);
      },
      async file(ids, pageId, at) {
        await client.query(TOUCH_PAGES_OF, [scopeId, ids, at]);
        await client.query(
          "UPDATE memory_facts SET page_id = $3 WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL",
          [scopeId, ids, pageId ?? null],
        );
        await client.query(TOUCH_PAGES_OF, [scopeId, ids, at]);
      },
      pages: async () => (await client.query(PAGES, [scopeId])).rows.map(page),
      async insertPage(p, at) {
        const { rows } = await client.query(
          `INSERT INTO memory_pages(scope_id, kind, title, summary, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
          [scopeId, p.kind, p.title, p.summary, at],
        );
        return String((rows[0] as Row).id);
      },
      async updatePage(id, patch, at) {
        await client.query(
          `UPDATE memory_pages SET kind = COALESCE($3, kind), title = COALESCE($4, title),
             summary = COALESCE($5, summary), updated_at = $6
           WHERE scope_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [scopeId, id, patch.kind ?? null, patch.title ?? null, patch.summary ?? null, at],
        );
      },
      async removePage(id, at) {
        await client.query(
          "UPDATE memory_pages SET deleted_at = $3 WHERE scope_id = $1 AND id = $2 AND deleted_at IS NULL",
          [scopeId, id, at],
        );
        await client.query(
          "UPDATE memory_facts SET deleted_at = $3 WHERE scope_id = $1 AND page_id = $2 AND deleted_at IS NULL",
          [scopeId, id, at],
        );
      },
      async restorePage(id, at) {
        const { rows } = await client.query(
          "SELECT deleted_at FROM memory_pages WHERE scope_id = $1 AND id = $2 AND deleted_at IS NOT NULL",
          [scopeId, id],
        );
        if (!rows.length) return false;
        await client.query(
          "UPDATE memory_pages SET deleted_at = NULL, updated_at = $3 WHERE scope_id = $1 AND id = $2",
          [scopeId, id, at],
        );
        await client.query(
          "UPDATE memory_facts SET deleted_at = NULL WHERE scope_id = $1 AND page_id = $2 AND deleted_at = $3",
          [scopeId, id, (rows[0] as Row).deleted_at],
        );
        return true;
      },
    };
  }

  const read = async <T>(sql: string, scopeId: ScopeId, row: (found: Row) => T): Promise<T[]> =>
    (await q(sql, [scopeId])).map(row);
  const store: FactStore = {
    list: (scopeId) => read(LIVE, scopeId, fact),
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
  return { ...createNotebookMemory(store), ...notebookPages(store) };
}
