import type { PgPool } from "../persistence/pg-pool.ts";
import type { TurnRequest } from "../types.ts";
import type { ApprovalDecisionsInFlight, Run, RunStore } from "./run-store.ts";
import { rowToRun, turnOrder } from "./run-rows.ts";

export function createRunReads(
  pg: PgPool,
): Pick<
  RunStore,
  | "getByDedupKey"
  | "delegationRuns"
  | "requestSources"
  | "activeForThreads"
  | "approvalDecisionsInFlight"
  | "hasRunningForThreads"
  | "activeForThread"
  | "inFlightForThread"
  | "inFlightForThreads"
  | "inFlight"
  | "activeSessionIds"
  | "list"
> {
  const { query: q } = pg;
  const reads: Pick<
    RunStore,
    | "getByDedupKey"
    | "delegationRuns"
    | "requestSources"
    | "activeForThreads"
    | "approvalDecisionsInFlight"
    | "hasRunningForThreads"
    | "activeForThread"
    | "inFlightForThread"
    | "inFlightForThreads"
    | "inFlight"
    | "activeSessionIds"
    | "list"
  > = {
    async getByDedupKey(dedupKey, client) {
      const sql = `SELECT * FROM runs WHERE idempotency_key = $1`;
      const { rows } = client ? await client.query(sql, [dedupKey]) : await q(sql, [dedupKey]);
      return rows[0] ? rowToRun(rows[0]) : null;
    },

    async delegationRuns(tenant, runIds, deadline, signal) {
      signal.throwIfAborted();
      if (!runIds.length) return [];
      const timeoutMs = deadline - Date.now();
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("delegation evidence deadline elapsed");
      const rows = await pg.forTenant(tenant).q(
        `WITH RECURSIVE chain(id, parent) AS (
           SELECT id, request::jsonb->>'delegatingRunId' FROM runs
           WHERE tenant_id = $1 AND id = ANY($2::text[]) AND request::jsonb->>'delegatingRunId' IS NOT NULL
           UNION
           SELECT r.id, r.request::jsonb->>'delegatingRunId' FROM runs r JOIN chain c ON r.id = c.parent
           WHERE r.tenant_id = $1
         )
         SELECT * FROM runs WHERE tenant_id = $1 AND id IN (SELECT id FROM chain)`,
        [tenant.id, runIds],
        { timeoutMs, signal },
      );
      return rows.map(rowToRun);
    },

    async requestSources(tenant, runIds) {
      if (!runIds.length) return new Map();
      const rows = await pg.forTenant(tenant).q(
        `SELECT id, request::jsonb -> 'actor' ->> 'id' AS actor, request::jsonb -> 'origin' ->> 'kind' AS origin,
                request::jsonb ->> 'surface' AS surface, request::jsonb ->> 'delegatingRunId' AS delegator
         FROM runs WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenant.id, [...new Set(runIds)]],
      );
      return new Map(
        rows.map((row) => [
          row.id as string,
          {
            actorId: row.actor as string,
            ...(row.origin ? { origin: { kind: row.origin } } : {}),
            ...(row.surface ? { surface: row.surface as string } : {}),
            ...(row.delegator ? { delegatingRunId: row.delegator as string } : {}),
          },
        ]),
      );
    },

    async activeForThreads(threadRefs) {
      if (!threadRefs.length) return new Map();
      const { rows } = await q(
        `SELECT current.* FROM unnest($1::text[]) AS threads(id)
         CROSS JOIN LATERAL (
           SELECT * FROM runs WHERE session_id = threads.id AND status IN ('pending', 'running')
           ORDER BY status = 'running' DESC, ${turnOrder("runs")} LIMIT 1
         ) current`,
        [[...new Set(threadRefs)]],
      );
      return new Map(
        rows.map((row) => {
          const run = rowToRun(row);
          return [run.sessionId, run];
        }),
      );
    },
    async approvalDecisionsInFlight(tenant, threadRefs) {
      const inFlight: ApprovalDecisionsInFlight = { decided: new Map(), replies: [] };
      if (!threadRefs.length) return inFlight;
      const rows = await pg.forTenant(tenant).q(
        `SELECT session_id, request::jsonb -> 'approval' AS approval,
                request::jsonb -> 'actor' ->> 'id' AS actor, created_at FROM runs
          WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status IN ('pending','running')
            AND (jsonb_typeof(request::jsonb -> 'approval') = 'object'
              OR request::jsonb -> 'declinePendingApprovals' = 'true'::jsonb)`,
        [tenant.id, [...new Set(threadRefs)]],
      );
      for (const row of rows) {
        const at = Number(row.created_at);
        const decision = row.approval as TurnRequest["approval"] | null;
        if (!decision) {
          if (row.actor) inFlight.replies.push({ threadRef: String(row.session_id), actor: String(row.actor), at });
          continue;
        }
        for (const requestId of [decision.requestId, ...(decision.also ?? [])])
          inFlight.decided.set(requestId, Math.max(inFlight.decided.get(requestId) ?? 0, at));
      }
      return inFlight;
    },
    async hasRunningForThreads(tenant, threadRefs): Promise<boolean> {
      if (!threadRefs.length) return false;
      const rows = await pg
        .forTenant(tenant)
        .q(
          "SELECT EXISTS (SELECT 1 FROM runs WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status = 'running') AS running",
          [tenant.id, [...new Set(threadRefs)]],
        );
      return Boolean(rows[0]?.running);
    },

    async activeForThread(sessionId: string): Promise<Run | null> {
      return (await reads.activeForThreads([sessionId])).get(sessionId) ?? null;
    },

    async inFlightForThread(sessionId: string): Promise<Run[]> {
      return reads.inFlightForThreads([sessionId]);
    },

    async inFlightForThreads(threadRefs) {
      if (!threadRefs.length) return [];
      const { rows } = await q(
        `SELECT * FROM runs WHERE session_id = ANY($1::text[]) AND status IN ('pending','running') ORDER BY (status = 'running') DESC, ${turnOrder("runs")}`,
        [[...new Set(threadRefs)]],
      );
      return rows.map(rowToRun);
    },

    async inFlight(tenant, actorIds) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT * FROM runs WHERE tenant_id = $1 AND status IN ('pending','running')
           AND request::jsonb -> 'actor' ->> 'id' = ANY($2::text[])`,
        [tenant.id, actorIds],
      );
      return rows.map(rowToRun);
    },

    async activeSessionIds(): Promise<string[]> {
      const { rows } = await q("SELECT DISTINCT session_id FROM runs WHERE status IN ('pending','running')");
      return rows.map((r) => r.session_id as string);
    },

    async list({
      limit = 200,
      threadRef,
      surface,
    }: { limit?: number; threadRef?: string; surface?: string } = {}): Promise<Run[]> {
      const { rows } = threadRef
        ? await q(
            surface
              ? "SELECT * FROM runs WHERE session_id = $1 AND request::jsonb ->> 'surface' = $3 ORDER BY created_at DESC, seq DESC LIMIT $2"
              : "SELECT * FROM runs WHERE session_id = $1 OR starts_with(session_id, $1 || ':task:') OR starts_with(session_id, $1 || ':status:') ORDER BY created_at DESC, seq DESC LIMIT $2",
            surface ? [threadRef, limit, surface] : [threadRef, limit],
          )
        : await q("SELECT * FROM runs ORDER BY created_at DESC, seq DESC LIMIT $1", [limit]);
      return rows.map(rowToRun);
    },
  };
  return reads;
}
