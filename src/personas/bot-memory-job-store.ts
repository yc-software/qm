import { poolBoss } from "../cron/job-queue.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { tsOf, USER_KINDS } from "../sessions/items.ts";
import { claimRows } from "../tenants/claim.ts";
import type { ScopeId } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";

export const EXTRACT_IDLE_MS = 2 * 60_000;
const DREAM_INTERVAL_MS = 24 * 60 * 60_000;

export interface BotMemoryOutcome {
  at: number;
  outcome: "ok" | "skipped" | "failed";
  reason?: string;
  error?: string;
  ms: number;
  counts: Record<string, number>;
}

interface BotMemoryJob {
  extractDueAt: number | null;
  dreamDueAt: number;
  dreamedAt: number | null;
  lastExtract: BotMemoryOutcome | null;
  lastDream: BotMemoryOutcome | null;
}

export interface BotMemoryCursor {
  sessionId: string;
  reviewedSeq: number;
  notedSeq: number;
}

export interface DreamCursor {
  sessionId: string;
  notedAt: number;
  sinceSeq: number | null;
}

export type Pass = "extract" | "dream";
export type BotMemoryJobStore = ReturnType<typeof createPostgresBotMemoryJobStore>;

export function createPostgresBotMemoryJobStore(connectionString: string) {
  const pg = createPgPool(connectionString);
  const q = (tenant: Tenant, sql: string, params: unknown[]) => pg.forTenant(tenant).q(sql, [tenant.id, ...params]);
  return {
    boss: poolBoss(() => pg, { migrate: false, schedule: false }),
    async noteTurn(tenant: Tenant, scope: ScopeId, sessionId: string, seq: number, now: number) {
      await q(
        tenant,
        `WITH job AS (
           INSERT INTO bot_memory_jobs AS j (tenant_id, scope_id, dream_due_at, extract_due_at)
           VALUES ($1, $2, $5::bigint + ${DREAM_INTERVAL_MS}, $5::bigint + ${EXTRACT_IDLE_MS})
           ON CONFLICT (tenant_id, scope_id) DO UPDATE SET
             extract_due_at = COALESCE(j.extract_due_at, EXCLUDED.extract_due_at)
           RETURNING j.tenant_id, j.scope_id
         )
         INSERT INTO bot_memory_cursors AS c (tenant_id, scope_id, session_id, reviewed_seq, noted_seq, noted_at)
         SELECT job.tenant_id, job.scope_id, $3, $4::bigint - 1, $4, $5 FROM job
         ON CONFLICT (tenant_id, scope_id, session_id) DO UPDATE SET
           noted_seq = GREATEST(c.noted_seq, EXCLUDED.noted_seq), noted_at = EXCLUDED.noted_at`,
        [scope, sessionId, seq, now],
      );
    },

    async due(now: number) {
      const due = async (pass: Pass) =>
        (await claimRows(pg, "claim_due_bot_memory_jobs", [now, pass])).map(({ tenantId, id }) => ({
          tenantId,
          scope: id,
          pass,
        }));
      return [...(await due("extract")), ...(await due("dream"))];
    },

    async record(tenant: Tenant, scope: ScopeId, pass: Pass, outcome: BotMemoryOutcome) {
      if (pass === "dream") {
        await q(
          tenant,
          `UPDATE bot_memory_jobs SET last_dream = $3,
          dream_due_at = CASE WHEN $4 = 'failed' THEN dream_due_at ELSE $5 END,
          dreamed_at = CASE WHEN $4 = 'ok' THEN $6 ELSE dreamed_at END WHERE tenant_id = $1 AND scope_id = $2`,
          [scope, outcome, outcome.outcome, outcome.at + DREAM_INTERVAL_MS, outcome.at],
        );
        return;
      }
      await pg.forTenant(tenant).transaction(async (client) => {
        const key = [tenant.id, scope];
        await client.query("SELECT 1 FROM bot_memory_jobs WHERE tenant_id = $1 AND scope_id = $2 FOR UPDATE", key);
        await client.query(
          `UPDATE bot_memory_jobs SET last_extract = $3,
          extract_due_at = CASE WHEN EXISTS (SELECT 1 FROM bot_memory_cursors
            WHERE tenant_id = $1 AND scope_id = $2 AND noted_seq > reviewed_seq) THEN extract_due_at END
          WHERE tenant_id = $1 AND scope_id = $2`,
          [...key, outcome],
        );
      });
    },

    async get(tenant: Tenant, scope: ScopeId): Promise<BotMemoryJob | undefined> {
      const [row] = await q(
        tenant,
        `SELECT extract_due_at, dream_due_at, dreamed_at, last_extract, last_dream FROM bot_memory_jobs WHERE tenant_id = $1 AND scope_id = $2 AND tenant_id IN (SELECT qm_serving_tenants())`,
        [scope],
      );
      if (!row) return;
      return {
        extractDueAt: row.extract_due_at === null ? null : Number(row.extract_due_at),
        dreamDueAt: Number(row.dream_due_at),
        dreamedAt: row.dreamed_at === null ? null : Number(row.dreamed_at),
        lastExtract: row.last_extract as BotMemoryOutcome | null,
        lastDream: row.last_dream as BotMemoryOutcome | null,
      };
    },

    async pending(tenant: Tenant, scope: ScopeId): Promise<BotMemoryCursor[]> {
      return (
        await q(
          tenant,
          `SELECT session_id, reviewed_seq, noted_seq FROM bot_memory_cursors
            WHERE tenant_id = $1 AND scope_id = $2 AND noted_seq > reviewed_seq ORDER BY noted_at`,
          [scope],
        )
      ).map((row) => ({
        sessionId: String(row.session_id),
        reviewedSeq: Number(row.reviewed_seq),
        notedSeq: Number(row.noted_seq),
      }));
    },

    async dreamCursors(tenant: Tenant, scope: ScopeId, sinceAt: number): Promise<DreamCursor[]> {
      const rows = await q(
        tenant,
        `SELECT c.session_id, c.noted_at, min(i.seq) AS since_seq FROM bot_memory_cursors c
          LEFT JOIN items i ON i.tenant_id = c.tenant_id AND i.session_id = c.session_id
            AND i.kind IN ${USER_KINDS} AND i.created_at >= ${tsOf("$3::bigint")} AND i.body->>'botMemoryScope' = c.scope_id
          WHERE c.tenant_id = $1 AND c.scope_id = $2 AND c.noted_at >= $3
          GROUP BY c.session_id, c.noted_at ORDER BY c.noted_at`,
        [scope, sinceAt],
      );
      return rows.map((row) => ({
        sessionId: String(row.session_id),
        notedAt: Number(row.noted_at),
        sinceSeq: row.since_seq === null ? null : Number(row.since_seq),
      }));
    },

    async advance(tenant: Tenant, scope: ScopeId, sessionId: string, reviewedSeq: number) {
      await q(
        tenant,
        `UPDATE bot_memory_cursors SET reviewed_seq = GREATEST(reviewed_seq, $4)
          WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3`,
        [scope, sessionId, reviewedSeq],
      );
    },

    async drop(tenant: Tenant, scope: ScopeId, sessionId: string) {
      await q(tenant, `DELETE FROM bot_memory_cursors WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3`, [
        scope,
        sessionId,
      ]);
    },

    async reset(tenant: Tenant, scope: ScopeId) {
      await q(tenant, `DELETE FROM bot_memory_jobs WHERE tenant_id = $1 AND scope_id = $2`, [scope]);
    },
  };
}
