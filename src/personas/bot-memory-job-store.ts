import { createPgPool } from "../persistence/pg-pool.ts";
import { claimRows, type ClaimedRow } from "../tenants/claim.ts";
import type { ScopeId } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";

export const EXTRACT_IDLE_MS = 2 * 60_000;
const EXTRACT_MAX_WAIT_MS = 10 * 60_000;
export const DREAM_INTERVAL_MS = 24 * 60 * 60_000;
const LEASE_MS = 15 * 60_000;

export interface BotMemoryOutcome {
  at: number;
  outcome: "ok" | "skipped" | "failed";
  reason?: string;
  error?: string;
  ms?: number;
  counts?: Record<string, number>;
}

export interface BotMemoryJob {
  scope: ScopeId;
  createdAt: number;
  extractDueAt: number | null;
  pendingSince: number | null;
  extractAttempts: number;
  dreamDueAt: number;
  dreamedAt: number | null;
  dreamAttempts: number;
  leaseUntil: number | null;
  lastExtract: BotMemoryOutcome | null;
  lastDream: BotMemoryOutcome | null;
}

export interface BotMemoryCursor {
  sessionId: string;
  reviewedSeq: number;
  notedSeq: number;
  notedAt: number;
  eligibleSeqs: number[];
}

export interface JobRelease {
  extract?: { outcome: BotMemoryOutcome; retryAt?: number };
  dream?: { outcome: BotMemoryOutcome; nextAt: number; dreamed: boolean };
}

export interface BotMemoryJobStore {
  noteTurn(
    tenant: Tenant,
    scope: ScopeId,
    sessionId: string,
    fromSeq: number,
    actorId: string,
    now: number,
  ): Promise<void>;
  renew(tenant: Tenant, scope: ScopeId, token: string, now: number): Promise<boolean>;
  claimDue(now: number): Promise<ClaimedRow[]>;
  lease(tenant: Tenant, scope: ScopeId, token: string, now: number): Promise<BotMemoryJob | undefined>;
  release(tenant: Tenant, scope: ScopeId, token: string, now: number, done: JobRelease): Promise<void>;
  get(tenant: Tenant, scope: ScopeId): Promise<BotMemoryJob | undefined>;
  cursors(tenant: Tenant, scope: ScopeId): Promise<BotMemoryCursor[]>;
  advance(tenant: Tenant, scope: ScopeId, sessionId: string, reviewedSeq: number): Promise<void>;
  drop(tenant: Tenant, scope: ScopeId, sessionId: string): Promise<void>;
  request(tenant: Tenant, scope: ScopeId, run: "extract" | "dream", now: number): Promise<boolean>;
  reset(tenant: Tenant, scope: ScopeId): Promise<void>;
}

type Row = Record<string, unknown>;

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function jobFromRow(row: Row): BotMemoryJob {
  return {
    scope: row.scope_id as ScopeId,
    createdAt: Number(row.created_at),
    extractDueAt: num(row.extract_due_at),
    pendingSince: num(row.pending_since),
    extractAttempts: Number(row.extract_attempts),
    dreamDueAt: Number(row.dream_due_at),
    dreamedAt: num(row.dreamed_at),
    dreamAttempts: Number(row.dream_attempts),
    leaseUntil: num(row.lease_until),
    lastExtract: (row.last_extract as BotMemoryOutcome | null) ?? null,
    lastDream: (row.last_dream as BotMemoryOutcome | null) ?? null,
  };
}

const JOB_COLUMNS = `scope_id, created_at, extract_due_at, pending_since, extract_attempts, dream_due_at, dreamed_at,
  dream_attempts, lease_until, last_extract, last_dream`;

const PENDING = `EXISTS (SELECT 1 FROM bot_memory_cursors c
  WHERE c.tenant_id = j.tenant_id AND c.scope_id = j.scope_id AND c.noted_seq > c.reviewed_seq)`;

export function createPostgresBotMemoryJobStore(connectionString: string): BotMemoryJobStore {
  const pg = createPgPool(connectionString);
  const q = (tenant: Tenant, sql: string, params: unknown[]) => pg.forTenant(tenant).q(sql, [tenant.id, ...params]);
  return {
    async noteTurn(tenant, scope, sessionId, fromSeq, actorId, now) {
      await q(
        tenant,
        `WITH said AS (
           SELECT array_agg(i.seq ORDER BY i.seq) AS seqs FROM items i
            WHERE i.tenant_id = $1 AND i.session_id = $3 AND i.seq >= $4 AND i.author = $6
              AND i.kind IN ('UserMessage', 'SteeringMessage')
         ), job AS (
           INSERT INTO bot_memory_jobs AS j (tenant_id, scope_id, created_at, dream_due_at, pending_since, extract_due_at)
           SELECT $1, $2, $5, $5::bigint + ${DREAM_INTERVAL_MS}, $5, $5::bigint + ${EXTRACT_IDLE_MS} FROM said WHERE seqs IS NOT NULL
           ON CONFLICT (tenant_id, scope_id) DO UPDATE SET
             extract_due_at = CASE WHEN j.extract_attempts > 0 THEN j.extract_due_at
               ELSE LEAST($5::bigint + ${EXTRACT_IDLE_MS}, COALESCE(j.pending_since, $5::bigint) + ${EXTRACT_MAX_WAIT_MS}) END,
             pending_since = COALESCE(j.pending_since, $5::bigint)
           RETURNING j.tenant_id, j.scope_id
         )
         INSERT INTO bot_memory_cursors AS c (tenant_id, scope_id, session_id, reviewed_seq, noted_seq, eligible_seqs, noted_at)
         SELECT job.tenant_id, job.scope_id, $3, said.seqs[1] - 1, said.seqs[cardinality(said.seqs)], said.seqs, $5
           FROM job, said
         ON CONFLICT (tenant_id, scope_id, session_id) DO UPDATE SET
           noted_seq = GREATEST(c.noted_seq, EXCLUDED.noted_seq), noted_at = EXCLUDED.noted_at,
           eligible_seqs = ARRAY(SELECT DISTINCT s FROM unnest(c.eligible_seqs || EXCLUDED.eligible_seqs) s ORDER BY s)`,
        [scope, sessionId, fromSeq, now, actorId],
      );
    },

    async renew(tenant, scope, token, now) {
      const rows = await q(
        tenant,
        `UPDATE bot_memory_jobs SET lease_until = $4 WHERE tenant_id = $1 AND scope_id = $2 AND lease_token = $3
          RETURNING scope_id`,
        [scope, token, now + LEASE_MS],
      );
      return rows.length > 0;
    },

    claimDue(now) {
      return claimRows(pg, "claim_due_bot_memory_jobs", [now]);
    },

    async lease(tenant, scope, token, now) {
      const [row] = await q(
        tenant,
        `UPDATE bot_memory_jobs SET lease_token = $3, lease_until = $4
          WHERE tenant_id = $1 AND scope_id = $2 AND (lease_until IS NULL OR lease_until <= $5)
          RETURNING ${JOB_COLUMNS}`,
        [scope, token, now + LEASE_MS, now],
      );
      return row ? jobFromRow(row) : undefined;
    },

    async release(tenant, scope, token, now, done) {
      const params: unknown[] = [scope, token];
      const set = ["lease_token = NULL", "lease_until = NULL"];
      const param = (value: unknown) => `$${params.push(value) + 1}`;
      if (done.extract) {
        const next = param(done.extract.retryAt ?? now);
        set.push(
          `last_extract = ${param(JSON.stringify(done.extract.outcome))}::jsonb`,
          `extract_attempts = ${done.extract.retryAt === undefined ? "0" : "j.extract_attempts + 1"}`,
          `extract_due_at = CASE WHEN ${PENDING} THEN GREATEST(COALESCE(j.extract_due_at, 0), ${next}::bigint) END`,
          `pending_since = CASE WHEN ${PENDING} THEN ${param(now)}::bigint END`,
        );
      }
      if (done.dream) {
        set.push(
          `last_dream = ${param(JSON.stringify(done.dream.outcome))}::jsonb`,
          `dream_due_at = ${param(done.dream.nextAt)}`,
          `dream_attempts = ${done.dream.outcome.outcome === "failed" ? "j.dream_attempts + 1" : "0"}`,
          ...(done.dream.dreamed ? [`dreamed_at = ${param(done.dream.outcome.at)}`] : []),
        );
      }
      await q(
        tenant,
        `UPDATE bot_memory_jobs j SET ${set.join(", ")} WHERE j.tenant_id = $1 AND j.scope_id = $2 AND j.lease_token = $3`,
        params,
      );
    },

    async get(tenant, scope) {
      const [row] = await q(
        tenant,
        `SELECT ${JOB_COLUMNS} FROM bot_memory_jobs WHERE tenant_id = $1 AND scope_id = $2`,
        [scope],
      );
      return row ? jobFromRow(row) : undefined;
    },

    async cursors(tenant, scope) {
      return (
        await q(
          tenant,
          `SELECT session_id, reviewed_seq, noted_seq, noted_at, eligible_seqs FROM bot_memory_cursors
            WHERE tenant_id = $1 AND scope_id = $2 ORDER BY noted_at`,
          [scope],
        )
      ).map((row) => ({
        sessionId: String(row.session_id),
        reviewedSeq: Number(row.reviewed_seq),
        notedSeq: Number(row.noted_seq),
        notedAt: Number(row.noted_at),
        eligibleSeqs: (row.eligible_seqs as unknown[]).map(Number),
      }));
    },

    async advance(tenant, scope, sessionId, reviewedSeq) {
      await q(
        tenant,
        `UPDATE bot_memory_cursors SET reviewed_seq = GREATEST(reviewed_seq, $4)
          WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3`,
        [scope, sessionId, reviewedSeq],
      );
    },

    async drop(tenant, scope, sessionId) {
      await q(tenant, `DELETE FROM bot_memory_cursors WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3`, [
        scope,
        sessionId,
      ]);
    },

    async request(tenant, scope, run, now) {
      const column = run === "extract" ? "extract_due_at" : "dream_due_at";
      const rows = await q(
        tenant,
        `UPDATE bot_memory_jobs SET ${column} = $3 WHERE tenant_id = $1 AND scope_id = $2 RETURNING scope_id`,
        [scope, now],
      );
      return rows.length > 0;
    },

    async reset(tenant, scope) {
      await q(tenant, `DELETE FROM bot_memory_jobs WHERE tenant_id = $1 AND scope_id = $2`, [scope]);
    },
  };
}
