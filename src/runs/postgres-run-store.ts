import type { Tenant } from "../tenants/context.ts";
import { randomUUID } from "node:crypto";
import { createPgPool, type PoolClient } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { isObj } from "../util/objects.ts";
import type { TurnResult } from "../types.ts";
import type { EnqueueInput, EnqueueResult, ReapEvent, Run, RunStop, RunStore } from "./run-store.ts";
import { countedClaims, isTerminal, runPriority, stopErrorCode, withTraceCarrier } from "./run-store.ts";
import { createRunWatch, NOTIFY_SESSION_AVAILABLE } from "./run-watch.ts";
import { createRunReturns } from "./run-returns.ts";
import { createRunReads } from "./run-reads.ts";
import { runLineage } from "./run-lineage.ts";
import { parked, rowToRun, turnOrder } from "./run-rows.ts";
import { claimRows, claimThenBind, claimThenLoad, type ClaimedRow } from "../tenants/claim.ts";

export async function lockThreadsRuns(
  client: PoolClient,
  tenantId: string,
  threadRefs: readonly string[],
): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || ref, 1)) FROM unnest($2::text[]) AS ref ORDER BY ref",
    [tenantId, [...new Set(threadRefs)]],
  );
}

export async function purgeRunChildren(client: PoolClient, tenantId: string, runIds: readonly string[]): Promise<void> {
  if (!runIds.length) return;
  await client.query("DELETE FROM run_activity WHERE tenant_id = $1 AND run_id = ANY($2::text[])", [tenantId, runIds]);
  await client.query("DELETE FROM run_signals WHERE tenant_id = $1 AND run_id = ANY($2::text[])", [tenantId, runIds]);
}

export interface PostgresRuntime {
  runs: RunStore;
  close(): Promise<void>;
}

function isUniqueViolation(err: unknown): boolean {
  return isObj(err) && err.code === "23505";
}

const before = (a: string, b: string) => `(CASE
    WHEN ${parked(a)} IS NOT TRUE AND ${parked(b)} IS NOT TRUE
      THEN (${a}.created_at, ${a}.seq) < (${b}.created_at, ${b}.seq)
    ELSE (${turnOrder(a)}) < (${turnOrder(b)}) END)`;

const claimable = (
  now: string,
  behindRunning = false,
) => `candidate.status='pending' AND candidate.retry_after <= ${now}
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (${behindRunning ? "false" : "sibling.status='running'"} OR (sibling.status='pending'
        AND (sibling.retry_after > ${now} OR ${before("sibling", "candidate")})))
    OFFSET 0
  )`;

const FENCE_HOLD_MS = 600_000;

export function createPostgresRunStore(connectionString: string, opts?: { maxClaims?: number }): PostgresRuntime {
  const maxClaims = opts?.maxClaims ?? Number.POSITIVE_INFINITY;

  const pg = createPgPool(connectionString);
  const { query: q, close: closePool } = pg;

  async function getRun(id: string): Promise<Run | null> {
    const { rows } = await q("SELECT * FROM runs WHERE id = $1", [id]);
    return rows[0] ? rowToRun(rows[0]) : null;
  }
  const { close: closeWatch, ...watch } = createRunWatch(connectionString, pg, getRun);
  function loaded(claim: () => Promise<ClaimedRow[]>): Promise<Run[]> {
    return claimThenLoad(claim, async (ids) =>
      (await q("SELECT * FROM runs WHERE id = ANY($1)", [ids])).rows.map(rowToRun),
    );
  }
  const terminalListeners: Array<(run: Run) => void> = [];
  function settle(run: Run | null): void {
    if (!run || !isTerminal(run.status)) return;
    for (const listener of terminalListeners) listener(run);
  }
  async function retire(
    run: Run,
    error: string,
    retry: boolean,
    opts?: { ifExpiredAt?: number; countsAsError?: boolean; retryAfterMs?: number; stop?: RunStop },
  ): Promise<{ requeued: boolean; applied: boolean }> {
    const ifExpiredAt = opts?.ifExpiredAt ?? null;
    const countsAsError = opts?.countsAsError ?? false;
    const errorAttemptsAfter = run.errorAttempts + (countsAsError ? 1 : 0);
    const overClaimed = countedClaims(run) >= maxClaims;
    if (retry && errorAttemptsAfter < run.maxAttempts && !overClaimed) {
      const { rowCount } = await q(
        `UPDATE runs SET status='pending', lease_token=NULL, lease_expires_at=NULL, worker_id=NULL,
           error_attempts=error_attempts+$4, retry_after=$5, last_stop=$6
         WHERE id=$1 AND lease_token=$2 AND status='running' AND ($3::bigint IS NULL OR lease_expires_at <= $3) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [
          run.id,
          run.leaseToken,
          ifExpiredAt,
          countsAsError ? 1 : 0,
          Date.now() + Math.max(0, opts?.retryAfterMs ?? 0),
          JSON.stringify(opts?.stop ?? (countsAsError ? { kind: "error" } : { kind: "lease_expired" })),
        ],
      );
      return { requeued: rowCount > 0, applied: rowCount > 0 };
    }
    const reason =
      !countsAsError && overClaimed && retry && errorAttemptsAfter < run.maxAttempts
        ? `run parked after ${countedClaims(run)} claims without completing (suspected crash loop)`
        : error;
    const result: TurnResult = { status: "failed", sessionId: run.sessionId, reason, ...stopErrorCode(opts?.stop) };
    const { rowCount } = await q(
      `UPDATE runs SET status='failed', result=$4, lease_token=NULL, lease_expires_at=NULL, worker_id=NULL, finished_at=$5,
         error_attempts=error_attempts+$6
       WHERE id=$1 AND lease_token=$2 AND status='running' AND ($3::bigint IS NULL OR lease_expires_at <= $3) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
      [run.id, run.leaseToken, ifExpiredAt, JSON.stringify(result), Date.now(), countsAsError ? 1 : 0],
    );
    if (rowCount > 0) settle(await getRun(run.id));
    return { requeued: false, applied: rowCount > 0 };
  }

  async function claim(
    workerId: string,
    ttlMs: number,
    target: { limit?: number; runId?: string } = {},
  ): Promise<Run[]> {
    const now = Date.now();
    try {
      const { rows } = await q(
        `WITH picked AS (
           SELECT candidate.id FROM runs candidate WHERE ${claimable("$3")}
             AND ($4::text IS NULL OR candidate.id=$4)
           ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE SKIP LOCKED LIMIT $5
         )
         UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
           attempts=attempts+1, started_at=COALESCE(started_at,$3)
         FROM picked WHERE runs.id = picked.id RETURNING runs.*`,
        [now + ttlMs, workerId, now, target.runId ?? null, target.limit ?? 1],
      );
      return rows.map(rowToRun);
    } catch (err) {
      if (isUniqueViolation(err)) return [];
      throw err;
    }
  }

  const runs: RunStore = {
    ...createRunReads(pg),
    ...createRunReturns(pg, loaded),
    ...watch,
    ...(Number.isFinite(maxClaims) ? { maxClaims } : {}),

    async enqueue(
      { sessionId, request, dedupKey, maxAttempts = 3 }: EnqueueInput,
      client?: PoolClient,
    ): Promise<EnqueueResult> {
      const id = randomUUID();
      const delegating = request.delegatingRunId ? await getRun(request.delegatingRunId) : null;
      const priority = runPriority(request, delegating?.priority ?? null);
      const insert = client ? (text: string, params: unknown[]) => client.query(text, params) : q;
      for (;;) {
        const { rows } = await insert(
          `WITH _lock AS MATERIALIZED (
             SELECT pg_advisory_xact_lock(hashtextextended(public.qm_bound_tenant()::text || ':' || $2, 1))
           )
           INSERT INTO runs(id, session_id, status, request, idempotency_key, attempts, max_attempts, created_at, claim_priority)
           SELECT $1,$2,'pending',$3,$4,0,$5,$6,$7 FROM _lock
           ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
           RETURNING *, ${NOTIFY_SESSION_AVAILABLE}`,
          [
            id,
            sessionId,
            jsonbStringify(withTraceCarrier(request)),
            dedupKey ?? null,
            maxAttempts,
            Date.now(),
            priority,
          ],
        );
        if (rows[0]) return { run: rowToRun(rows[0]), deduped: false };
        const existing = await runs.getByDedupKey(dedupKey!, client);
        if (existing) return { run: existing, deduped: true };
      }
    },

    async claim(workerId, ttlMs, limit = 1) {
      const now = Date.now();
      const claimed = await claimRows(pg, "claim_runs", [now + ttlMs, workerId, now, limit]).catch((err: unknown) => {
        if (isUniqueViolation(err)) return [];
        throw err;
      });
      return loaded(async () => claimed);
    },
    claimById: async (runId, workerId, ttlMs) => (await claim(workerId, ttlMs, { runId }))[0] ?? null,
    async personWaiting(createdBefore) {
      return (await claimRows(pg, "claim_waiting_runs", [createdBefore, Date.now()])).length > 0;
    },
    async personWaitingIn(sessionIds, createdBefore) {
      const { rows } = await q(
        `SELECT DISTINCT candidate.session_id FROM runs candidate WHERE candidate.session_id = ANY($1::text[])
           AND candidate.claim_priority=0 AND candidate.created_at <= $2 AND ${claimable("$3", true)}`,
        [sessionIds, createdBefore, Date.now()],
      );
      return new Set(rows.map((row) => row.session_id as string));
    },

    async heartbeat(runId, leaseToken, ttlMs): Promise<boolean> {
      const { rowCount } = await q(
        "UPDATE runs SET lease_expires_at=$1 WHERE id=$2 AND lease_token=$3 AND status='running'",
        [Date.now() + ttlMs, runId, leaseToken],
      );
      return rowCount > 0;
    },

    async releaseLease(runId, leaseToken, stop, retryAfter = 0): Promise<boolean> {
      const { rowCount } = await q(
        `UPDATE runs SET status='pending', lease_token=NULL, lease_expires_at=NULL, worker_id=NULL, last_stop=COALESCE($3, last_stop), preemptions=preemptions+$4, handbacks=handbacks+1, retry_after=GREATEST(retry_after, $5) WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [runId, leaseToken, stop ? JSON.stringify(stop) : null, stop?.kind === "parked" ? 1 : 0, retryAfter],
      );
      return rowCount > 0;
    },

    async complete(runId, leaseToken, result): Promise<boolean> {
      const { rowCount } = await q(
        `UPDATE runs SET status='done', result=$1, lease_token=NULL, lease_expires_at=NULL, finished_at=$2
         WHERE id=$3 AND lease_token=$4 RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [JSON.stringify(result), Date.now(), runId, leaseToken],
      );
      if (rowCount > 0) {
        settle(await getRun(runId));
        return true;
      }
      return false;
    },

    async fail(runId, leaseToken, error, opts): Promise<{ requeued: boolean }> {
      const run = await getRun(runId);
      if (!run || run.leaseToken !== leaseToken) return { requeued: false };
      return {
        requeued: (
          await retire(run, error, opts?.retry !== false, {
            countsAsError: true,
            retryAfterMs: opts?.retryAfterMs,
            ...(opts?.stop ? { stop: opts.stop } : {}),
          })
        ).requeued,
      };
    },

    async noteTurnUserSeq(runId: string, seq: number): Promise<boolean> {
      const { rowCount } = await q("UPDATE runs SET turn_user_seq=$2 WHERE id=$1 AND turn_user_seq IS NULL", [
        runId,
        seq,
      ]);
      return rowCount > 0;
    },

    async markBotLimited(tenant, runId): Promise<void> {
      await pg
        .forTenant(tenant)
        .q("UPDATE runs SET bot_limited = true WHERE tenant_id = $1 AND id = $2 AND NOT bot_limited", [
          tenant.id,
          runId,
        ]);
    },

    async rehome(tenant, runId, leaseToken, request): Promise<void> {
      await pg.forTenant(tenant).q(
        `UPDATE runs SET request = (request::jsonb || $4::jsonb)::text
         WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND status = 'running'`,
        [tenant.id, runId, leaseToken, pgTextSafe(JSON.stringify(request))],
      );
    },

    async rehomeInFlight(tenant, requests): Promise<void> {
      if (!requests.size) return;
      await pg.forTenant(tenant).q(
        `UPDATE runs r SET request = (r.request::jsonb || m.request::jsonb)::text
           FROM unnest($2::text[], $3::text[]) AS m(thread_ref, request)
          WHERE r.tenant_id = $1 AND r.session_id = m.thread_ref AND r.status IN ('pending', 'running')`,
        [tenant.id, [...requests.keys()], [...requests.values()].map((request) => pgTextSafe(JSON.stringify(request)))],
      );
    },

    onTerminal(listener): void {
      terminalListeners.push(listener);
    },

    get: getRun,

    async editPendingText(runId: string, text: string, expectedText: string): Promise<boolean> {
      const { rowCount } = await q(
        `UPDATE runs SET request = (request::jsonb || jsonb_build_object('text', $2::text, 'displayText', $2::text))::text
         WHERE id = $1 AND status = 'pending' AND attempts = 0 AND turn_user_seq IS NULL
         AND COALESCE(request::jsonb ->> 'displayText', request::jsonb ->> 'text') = $3`,
        [runId, pgTextSafe(text), pgTextSafe(expectedText)],
      );
      return (rowCount ?? 0) > 0;
    },

    async withdraw(runId: string, opts): Promise<boolean> {
      const { rowCount } = await q(
        `DELETE FROM runs WHERE id = $1 AND status = 'pending' AND (NOT $2::boolean OR (attempts = 0 AND turn_user_seq IS NULL)) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [runId, Boolean(opts?.unstartedOnly)],
      );
      return (rowCount ?? 0) > 0;
    },

    async withdrawEach(tenant, runIds, opts) {
      if (!runIds.length) return new Set();
      const rows = await pg
        .forTenant(tenant)
        .q(
          `DELETE FROM runs WHERE tenant_id = $1 AND id = ANY($2::text[]) AND status = 'pending' AND (NOT $3::boolean OR (attempts = 0 AND turn_user_seq IS NULL)) RETURNING id, ${NOTIFY_SESSION_AVAILABLE}`,
          [tenant.id, runIds, Boolean(opts?.unstartedOnly)],
        );
      return new Set(rows.map((row) => row.id as string));
    },

    async lineage(tenant, runId) {
      const rows = await pg.forTenant(tenant).q(
        `WITH RECURSIVE ${runLineage("runs r WHERE r.tenant_id=$1 AND r.id=$2")}
           SELECT runs.*, work.child FROM work JOIN runs ON runs.tenant_id=work.tenant_id AND runs.id=work.id`,
        [tenant.id, runId],
      );
      return rows.map((row) => ({ run: rowToRun(row), child: row.child as string | null }));
    },

    async withdrawPendingForThreads(tenant, threadRefs): Promise<number> {
      if (!threadRefs.length) return 0;
      const unique = [...new Set(threadRefs)];
      return pg.forTenant(tenant).transaction(async (client) => {
        await lockThreadsRuns(client, tenant.id, unique);
        const gone = await client.query<{ id: string }>(
          `DELETE FROM runs WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status = 'pending' RETURNING id, ${NOTIFY_SESSION_AVAILABLE}`,
          [tenant.id, unique],
        );
        await purgeRunChildren(
          client,
          tenant.id,
          gone.rows.map((r) => r.id),
        );
        return gone.rows.length;
      });
    },

    async steerQueued(tenant, queuedRunId, targetRunId, signal) {
      const rows = await pg.forTenant(tenant).q(
        `WITH target AS (
           SELECT session_id FROM runs WHERE tenant_id=$7 AND id=$2 AND status IN ('pending','running') FOR UPDATE
         ), moved AS (
           DELETE FROM runs WHERE tenant_id=$7 AND id=$1 AND id<>$2 AND status='pending'
           AND NOT EXISTS (SELECT 1 FROM run_signals s WHERE s.tenant_id=runs.tenant_id AND s.run_id=runs.id AND s.consumed_at IS NULL)
           AND COALESCE(request::jsonb->>'displayText',request::jsonb->>'text') = $5::jsonb->'request'->>'text'
           AND request::jsonb #>> '{origin,kind}' IS NOT NULL
           AND session_id=(SELECT session_id FROM target)
           RETURNING id, seq, created_at, request::jsonb->'origin' AS origin, ${NOTIFY_SESSION_AVAILABLE}
         ), sent AS (
           INSERT INTO run_signals(tenant_id,run_id,kind,text,payload,created_at,dedupe_key)
           SELECT $7,$2,$3,$4,jsonb_set($5::jsonb,'{request,origin}',origin) || jsonb_build_object('queuedSeq',seq::text),created_at,$6 FROM moved RETURNING id
         ) SELECT id, pg_notify('run_signals',$2) FROM sent`,
        [
          queuedRunId,
          targetRunId,
          signal.kind,
          signal.text === undefined ? null : pgTextSafe(signal.text),
          jsonbStringify({ ...signal, queuedRunId }),
          signal.dedupeKey ?? null,
          tenant.id,
        ],
      );
      return rows[0] ? String(rows[0].id) : undefined;
    },

    async reapExpired(opts?: {
      maxAgeMs?: number;
      onReap?: (event: ReapEvent, tenant: Tenant) => void;
    }): Promise<{ requeued: number; parked: number }> {
      const now = Date.now();
      let requeued = 0;
      let parked = 0;
      const reap = async (id: string, tenant: Tenant): Promise<void> => {
        const run = await getRun(id);
        if (!run) return;
        const tooOld = opts?.maxAgeMs !== undefined && run.startedAt !== null && now - run.startedAt > opts.maxAgeMs;
        const reason = tooOld ? "run exceeded max age (reaped)" : "lease expired (reaped)";
        const fenceToken = randomUUID();
        const fenced = await q(
          "UPDATE runs SET lease_token=$1, lease_expires_at=$5 WHERE id=$2 AND lease_token=$3 AND status='running' AND lease_expires_at <= $4 RETURNING id",
          [fenceToken, run.id, run.leaseToken, now, now + FENCE_HOLD_MS],
        );
        if (!fenced.rows[0]) return;
        const r = await retire({ ...run, leaseToken: fenceToken }, reason, !tooOld);
        if (!r.applied) return;
        if (r.requeued) requeued++;
        else parked++;
        opts?.onReap?.(
          {
            runId: run.id,
            sessionId: run.sessionId,
            workerId: run.workerId,
            attempts: run.attempts,
            errorAttempts: run.errorAttempts,
            outcome: r.requeued ? "requeued" : "parked",
          },
          tenant,
        );
      };
      await claimThenBind(() => claimRows(pg, "claim_expired_runs", [now]), reap);
      return { requeued, parked };
    },

    async close(): Promise<void> {
      await closeWatch();
      await closePool();
    },
  };

  return { runs, close: () => runs.close!() };
}
