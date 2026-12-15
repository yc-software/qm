import type { PgPool } from "../persistence/pg-pool.ts";
import type { TurnRequest } from "../types.ts";
import type { Run, RunStore } from "./run-store.ts";
import { rowToRun, turnOrder } from "./run-rows.ts";

export function createRunReads(
  pg: PgPool,
): Pick<
  RunStore,
  | "getByDedupKey"
  | "requestSources"
  | "activeForThreads"
  | "approvalDecisionsInFlight"
  | "hasRunningForThreads"
  | "activeForThread"
  | "inFlightForThread"
  | "inFlight"
  | "activeSessionIds"
  | "list"
> {
  const { query: q } = pg;
  const reads: Pick<
    RunStore,
    | "getByDedupKey"
    | "requestSources"
    | "activeForThreads"
    | "approvalDecisionsInFlight"
    | "hasRunningForThreads"
    | "activeForThread"
    | "inFlightForThread"
    | "inFlight"
    | "activeSessionIds"
    | "list"
  > = {
    async getByDedupKey(dedupKey) {
      const { rows } = await q(`SELECT * FROM runs WHERE idempotency_key = $1`, [dedupKey]);
      return rows[0] ? rowToRun(rows[0]) : null;
    },

    async requestSources(tenant, runIds) {
      if (!runIds.length) return new Map();
      const rows = await pg.forTenant(tenant).q(
        `SELECT id, request::jsonb -> 'actor' ->> 'id' AS actor, request::jsonb -> 'origin' ->> 'kind' AS origin,
                request::jsonb ->> 'surface' AS surface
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
      const rows = await pg.forTenant(tenant).q(
        `WITH live AS (
           SELECT id, request::jsonb -> 'approval' AS approval FROM runs
            WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status IN ('pending','running')
         )
         SELECT approval FROM live WHERE approval IS NOT NULL
         UNION ALL
         SELECT s.payload -> 'request' -> 'approval' FROM run_signals s JOIN live ON live.id = s.run_id
          WHERE s.tenant_id = $1 AND s.consumed_at IS NULL AND s.payload -> 'request' -> 'approval' IS NOT NULL`,
        [tenant.id, [...new Set(threadRefs)]],
      );
      return new Set(
        rows.flatMap((row) => {
          const decision = row.approval as NonNullable<TurnRequest["approval"]>;
          return [decision.requestId, ...(decision.also ?? [])];
        }),
      );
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
      const { rows } = await q(
        `SELECT * FROM runs WHERE session_id = $1 AND status IN ('pending','running') ORDER BY (status = 'running') DESC, ${turnOrder("runs")}`,
        [sessionId],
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
