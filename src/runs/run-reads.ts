import type { PgPool, PoolClient } from "../persistence/pg-pool.ts";
import type { StopScope, TurnRequest } from "../types.ts";
import type { ApprovalDecisionsInFlight, Run, RunStore } from "./run-store.ts";
import { rowToRun, turnOrder } from "./run-rows.ts";

export function createRunReads(
  pg: PgPool,
): Pick<
  RunStore,
  | "getByDedupKey"
  | "wakeStatuses"
  | "stopLineage"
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
  async function byKeys(keys: readonly string[], fields: "*" | "idempotency_key, status", client?: PoolClient) {
    if (!keys.length) return [];
    const sql = `SELECT ${fields} FROM runs WHERE tenant_id = qm_bound_tenant() AND idempotency_key = ANY($1::text[])`;
    return (client ? await client.query(sql, [keys]) : await q(sql, [keys])).rows;
  }
  async function liveRuns(threadRefs: readonly string[], selection: "first" | "all") {
    if (!threadRefs.length) return [];
    const order = `status = 'running' DESC, ${turnOrder("runs")}`;
    const { rows } = await q(
      `SELECT runs.* FROM unnest($1::text[]) WITH ORDINALITY AS threads(id, ord)
       CROSS JOIN LATERAL (
         SELECT * FROM runs WHERE tenant_id = qm_bound_tenant() AND session_id = threads.id AND status IN ('pending', 'running')
         ${selection === "first" ? `ORDER BY ${order} LIMIT 1` : ""}
       ) runs ${selection === "all" ? `ORDER BY threads.ord, ${order}` : ""}`,
      [[...new Set(threadRefs)]],
    );
    return rows.map(rowToRun);
  }
  const reads: Pick<
    RunStore,
    | "getByDedupKey"
    | "wakeStatuses"
    | "stopLineage"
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
      const rows = await byKeys([dedupKey], "*", client);
      return rows[0] ? rowToRun(rows[0]) : null;
    },

    async wakeStatuses(keys) {
      const rows = await byKeys(keys, "idempotency_key, status");
      return new Map(rows.map((r) => [r.idempotency_key as string, r.status as Run["status"]]));
    },

    async stopLineage(ids) {
      if (!ids.length) return new Map();
      const { rows } = await q(
        `WITH RECURSIVE lineage(tenant_id, id, parent) AS (
        SELECT tenant_id, id, request::jsonb->>'delegatingRunId' FROM runs WHERE tenant_id = qm_bound_tenant() AND id = ANY($1::text[])
        UNION
        SELECT r.tenant_id, r.id, r.request::jsonb->>'delegatingRunId' FROM lineage l
        JOIN runs r ON r.tenant_id=l.tenant_id AND r.id=l.parent
      )
      SELECT l.id, l.parent, r.result::jsonb->'stopped' AS stopped, r.result::jsonb->>'stopScope' AS scope,
             a.id AS abort, a.payload->>'scope' AS abort_scope
      FROM lineage l JOIN runs r USING (tenant_id, id)
      LEFT JOIN LATERAL (SELECT id, payload FROM run_signals WHERE tenant_id=l.tenant_id AND run_id=l.id
        AND kind='abort' AND consumed_at IS NULL ORDER BY id LIMIT 1) a ON true`,
        [ids],
      );
      return new Map(
        rows.map((r) => [
          r.id as string,
          {
            parent: r.parent as string | null,
            stopped: r.stopped === true || r.abort != null,
            scope: ((r.stopped ? r.scope : r.abort_scope) ?? undefined) as StopScope | undefined,
          },
        ]),
      );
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
      return new Map((await liveRuns(threadRefs, "first")).map((run) => [run.sessionId, run]));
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
      return liveRuns(threadRefs, "all");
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
