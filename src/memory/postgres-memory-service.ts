import type { PoolClient } from "pg";
import type { ScopeId } from "../types.ts";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { createNotebookMemory, type FactStoreTx, type MemoryService, type NotebookHint } from "./memory-service.ts";
import { factFromRow, queryRoomNotes } from "./room-notes-sql.ts";

const FACTS = `id, text, sensitivity, sources, source_unknown, author, session_id, created_at, updated_at
  FROM memory_facts WHERE deleted_at IS NULL`;
const LIVE = `SELECT ${FACTS} AND scope_id = $1 ORDER BY id`;

export function createPostgresMemoryService(connectionString: string): MemoryService {
  const pg = createPgPool(connectionString);
  const { q, pool } = pg;

  function tx(client: PoolClient, scopeId: ScopeId): FactStoreTx {
    return {
      client,
      list: async () => (await client.query(LIVE, [scopeId])).rows.map(factFromRow),
      async insert(f) {
        await client.query(
          `INSERT INTO memory_facts(scope_id, text, sensitivity, sources, source_unknown, author, session_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            scopeId,
            f.text,
            f.sensitivity,
            f.sources,
            f.sourceUnknown,
            f.author ?? null,
            f.sessionId ?? null,
            f.createdAt,
            f.updatedAt,
          ],
        );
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
        await client.query(
          "UPDATE memory_facts SET deleted_at = $3 WHERE scope_id = $1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL",
          [scopeId, ids, at],
        );
      },
    };
  }

  async function readNotebooks(scopes: readonly ScopeId[], hint: NotebookHint) {
    const rows = await pg.forTenant(hint.tenant).q(
      `SELECT scope_id, ${FACTS} AND scope_id = ANY($1::text[]) AND tenant_id = $2 AND EXISTS (
        SELECT FROM unnest($3::text[]) AS part WHERE strpos(lower(text COLLATE "C"),part) > 0
      ) ORDER BY id`,
      [scopes, hint.tenant.id, hint.containsAny],
    );
    const byScope = Map.groupBy(rows, (row) => row.scope_id);
    return new Map(scopes.map((scope) => [scope, { facts: (byScope.get(scope) ?? []).map(factFromRow) }] as const));
  }

  return {
    readNotebooks,
    ...createNotebookMemory({
      async list(scopeId, hint) {
        if (hint) return (await readNotebooks([scopeId], hint)).get(scopeId)!.facts;
        return (await q(LIVE, [scopeId])).map(factFromRow);
      },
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
    }),
    roomNotes: (input) => queryRoomNotes(pg.forTenant(input.tenant).q, input),
  };
}
