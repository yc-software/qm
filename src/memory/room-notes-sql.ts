import type { TenantDb } from "../persistence/pg-pool.ts";
import { ftsAnyWordSql } from "../persistence/full-text.ts";
import { isMemorySensitivity, type MemoryFact } from "./facts.ts";
import type { RoomNoteRow, RoomNotesInput } from "./memory-service.ts";

const ROOM_FACT_COLUMNS =
  "scope_id, id, text, sensitivity, sources, source_unknown, author, session_id, created_at, updated_at";

const ROOM_DISCLOSURE = `(
  (cardinality(f.sources) = 0 AND f.source_unknown AND f.scope_id = ANY($2::text[]))
  OR (
    cardinality(f.sources) > 0
    AND f.sources <@ $2::text[]
    AND (
      (NOT f.source_unknown AND f.sensitivity IN ('ordinary', 'sensitive', 'restricted'))
      OR f.scope_id = ANY($2::text[])
    )
  )
)`;

const ELIGIBLE_ROOM_FACT = `f.tenant_id = qm_bound_tenant()
  AND f.scope_id = ANY($1::text[])
  AND f.deleted_at IS NULL
  AND ${ROOM_DISCLOSURE}
  AND ($5::text IS NULL OR f.session_id IS DISTINCT FROM $5)`;

export function factFromRow(row: Record<string, unknown>): MemoryFact {
  const sensitivity = row.sensitivity;
  return {
    id: String(row.id),
    text: String(row.text),
    sensitivity: isMemorySensitivity(sensitivity) ? sensitivity : "unknown",
    sources: (row.sources as string[] | null) ?? [],
    sourceUnknown: row.source_unknown === true,
    ...(row.author ? { author: String(row.author) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toRoomRows(rows: readonly Record<string, unknown>[], matchedOverride?: boolean): RoomNoteRow[] {
  return rows.map((row) => ({
    scope: String(row.scope_id),
    fact: factFromRow(row),
    matched: matchedOverride ?? row.matched === true,
  }));
}

export async function queryRoomNotes(
  q: TenantDb["q"],
  input: RoomNotesInput,
  opts: {
    boundedPerRoom?: boolean;
    semantic?: { model: string; vector: number[]; minSimilarity?: number };
    timeoutMs?: number;
  } = {},
): Promise<RoomNoteRow[]> {
  const scopes = [...new Set(input.scopes)];
  const allowed = [...new Set(input.allowed)];
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
  if (!scopes.length || !allowed.length) return [];
  const queryOpts = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined;
  if (input.readScope !== undefined) {
    if (limit <= 0 || !scopes.includes(input.readScope)) return [];
    const rows = await q(
      `SELECT ${ROOM_FACT_COLUMNS}
       FROM (
         SELECT ${ROOM_FACT_COLUMNS}
         FROM memory_facts f
         WHERE f.tenant_id = qm_bound_tenant()
           AND f.scope_id = $1
           AND f.deleted_at IS NULL
           AND ${ROOM_DISCLOSURE}
         ORDER BY f.created_at DESC, f.id DESC
         LIMIT $3
       ) bounded
       ORDER BY id ASC`,
      [input.readScope, allowed, limit],
      queryOpts,
    );
    return toRoomRows(rows, true);
  }
  const query = input.query.trim();
  const priorIds = [...new Set(input.priorIds)];
  if (limit <= 0 || !query) {
    if (!priorIds.length) return [];
    const rows = await q(
      `WITH prior_ids AS (
         SELECT DISTINCT id::bigint AS id FROM unnest($3::text[]) AS id WHERE pg_input_is_valid(id, 'bigint')
       )
       SELECT f.scope_id, f.id, f.text, f.sensitivity, f.sources, f.source_unknown,
              f.author, f.session_id, f.created_at, f.updated_at
       FROM memory_facts f
       JOIN prior_ids p ON p.id = f.id
       WHERE f.tenant_id = qm_bound_tenant()
         AND f.scope_id = ANY($1::text[])
         AND f.deleted_at IS NULL
         AND ${ROOM_DISCLOSURE}
       ORDER BY f.id`,
      [scopes, allowed, priorIds],
      queryOpts,
    );
    return toRoomRows(rows, false);
  }
  const params: unknown[] = [scopes, allowed, priorIds, query, input.sessionId || null, limit];
  let rankedSql: string;
  if (opts.semantic) {
    const { model, vector } = opts.semantic;
    const minSimilarity = opts.semantic.minSimilarity ?? 0.2;
    params.push(model, vector.length, JSON.stringify(vector), 1 - minSimilarity, 1 - Math.min(0.2, minSimilarity));
    rankedSql = `SELECT ${ROOM_FACT_COLUMNS},
        row_number() OVER (ORDER BY distance ASC, fts_rank DESC, created_at DESC, id DESC) AS rn
      FROM (
        SELECT f.scope_id, f.id, f.text, f.sensitivity, f.sources, f.source_unknown,
               f.author, f.session_id, f.created_at, f.updated_at,
               CASE WHEN v.fact_id IS NOT NULL THEN v.embedding <=> $9::vector ELSE $11::double precision END AS distance,
               CASE WHEN v.fact_id IS NULL AND sq.tsq IS NOT NULL THEN ts_rank(to_tsvector('english', f.text), sq.tsq) ELSE 0::real END AS fts_rank
        FROM memory_facts f
        CROSS JOIN search_query sq
        LEFT JOIN memory_fact_vectors v
          ON v.tenant_id = qm_bound_tenant()
         AND v.scope_id = f.scope_id
         AND v.model = $7
         AND v.dimensions = $8
         AND v.fact_id = f.id
         AND v.fact_hash = f.text_hash
        WHERE ${ELIGIBLE_ROOM_FACT}
          AND (
            (v.fact_id IS NOT NULL AND v.embedding <=> $9::vector <= $10)
            OR (v.fact_id IS NULL AND sq.tsq IS NOT NULL AND to_tsvector('english', f.text) @@ sq.tsq)
          )
      ) scored
      ORDER BY distance ASC, fts_rank DESC, created_at DESC, id DESC
      LIMIT $6`;
  } else if (opts.boundedPerRoom) {
    params.push(Math.max(1, Math.ceil(limit / scopes.length)));
    rankedSql = `SELECT f.scope_id, f.id, f.text, f.sensitivity, f.sources, f.source_unknown,
        f.author, f.session_id, f.created_at, f.updated_at,
        row_number() OVER (ORDER BY ts_rank(tv.v, sq.tsq) DESC, f.created_at DESC, f.id DESC) AS rn
      FROM unnest($1::text[]) AS s(scope_id)
      CROSS JOIN LATERAL (
        SELECT ${ROOM_FACT_COLUMNS}
        FROM memory_facts f
        WHERE f.tenant_id = qm_bound_tenant()
          AND f.scope_id = s.scope_id
          AND f.deleted_at IS NULL
          AND ${ROOM_DISCLOSURE}
          AND ($5::text IS NULL OR f.session_id IS DISTINCT FROM $5)
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $7
      ) f
      CROSS JOIN search_query sq
      CROSS JOIN LATERAL (SELECT to_tsvector('english', f.text) AS v) tv
      WHERE sq.tsq IS NOT NULL
        AND tv.v @@ sq.tsq
      ORDER BY ts_rank(tv.v, sq.tsq) DESC, f.created_at DESC, f.id DESC
      LIMIT $6`;
  } else {
    rankedSql = `SELECT f.scope_id, f.id, f.text, f.sensitivity, f.sources, f.source_unknown,
        f.author, f.session_id, f.created_at, f.updated_at,
        row_number() OVER (ORDER BY ts_rank(tv.v, sq.tsq) DESC, f.created_at DESC, f.id DESC) AS rn
      FROM memory_facts f
      CROSS JOIN search_query sq
      CROSS JOIN LATERAL (SELECT to_tsvector('english', f.text) AS v) tv
      WHERE ${ELIGIBLE_ROOM_FACT}
        AND sq.tsq IS NOT NULL
        AND tv.v @@ sq.tsq
      ORDER BY ts_rank(tv.v, sq.tsq) DESC, f.created_at DESC, f.id DESC
      LIMIT $6`;
  }
  const rows = await q(
    `WITH search_query AS (
       SELECT ${ftsAnyWordSql("$4")} AS tsq
     ),
     ranked AS (
       ${rankedSql}
     ),
     prior_ids AS (
       SELECT DISTINCT id::bigint AS id FROM unnest($3::text[]) AS id WHERE pg_input_is_valid(id, 'bigint')
     ),
     prior AS (
       SELECT f.scope_id, f.id, f.text, f.sensitivity, f.sources, f.source_unknown,
              f.author, f.session_id, f.created_at, f.updated_at,
              NULL::bigint AS rn
       FROM memory_facts f
       JOIN prior_ids p ON p.id = f.id
       WHERE f.tenant_id = qm_bound_tenant()
         AND f.scope_id = ANY($1::text[])
         AND f.deleted_at IS NULL
         AND ${ROOM_DISCLOSURE}
         AND NOT EXISTS (SELECT 1 FROM ranked r WHERE r.id = f.id)
     )
     SELECT ${ROOM_FACT_COLUMNS}, rn IS NOT NULL AS matched
     FROM (
       SELECT * FROM ranked
       UNION ALL
       SELECT * FROM prior
     ) combined
     ORDER BY (rn IS NULL), rn, id`,
    params,
    queryOpts,
  );
  return toRoomRows(rows);
}
