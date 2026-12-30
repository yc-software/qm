import type { PgPool } from "../persistence/pg-pool.ts";
import { rowToSession } from "../sessions/session-rows.ts";
import type { Session, TurnRequest } from "../types.ts";
import type { ApprovalDecisionsInFlight, DelegatingRun, Run, RunStore } from "./run-store.ts";
import { rowToRun, turnOrder } from "./run-rows.ts";

type RunReads = Pick<
  RunStore,
  | "getByDedupKey"
  | "openingChain"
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
>;

function openingChain(pg: PgPool): RunStore["openingChain"] {
  return async (tenant, session) => {
    const rows = await pg.forTenant(tenant).q(
      `WITH RECURSIVE chain(id, run_id, opening) AS (
           SELECT $2::text, NULL::text, true
           UNION
           SELECT edge.* FROM chain c
           JOIN sessions s ON s.tenant_id = $1 AND s.scope_id = $3 AND s.id = c.id
           LEFT JOIN runs r ON r.tenant_id = $1 AND r.id = c.run_id
           CROSS JOIN LATERAL (
             SELECT s.parent_session_id, NULL::text, c.opening AND c.run_id IS NULL
               WHERE s.parent_session_id IS NOT NULL
             UNION ALL
             (SELECT s.id, first_run.id, true FROM runs first_run
               WHERE c.opening AND c.run_id IS NULL AND s.parent_session_id IS NULL
                 AND first_run.tenant_id = $1 AND first_run.session_id = s.thread_ref
               ORDER BY first_run.created_at, first_run.seq LIMIT 1)
             UNION ALL
             SELECT sender.id, NULL::text, false FROM sessions sender
               WHERE sender.tenant_id = $1 AND sender.id = r.request::jsonb->>'sessionSenderId'
             UNION ALL
             SELECT source.id, parent.id, false FROM runs parent
               JOIN sessions source ON source.tenant_id = $1 AND source.thread_ref = parent.session_id
               WHERE parent.tenant_id = $1 AND parent.id = r.request::jsonb->>'delegatingRunId'
             UNION ALL
             SELECT s.id, NULL::text, true WHERE NOT c.opening AND r.request::jsonb->'origin'->>'kind' = 'automation'
               AND r.request::jsonb->>'delegatingRunId' IS NULL
           ) edge
         )
         SELECT s.id, s.scope_id, s.thread_ref, s.type, s.created_at, s.parent_session_id, s.spawn_meta,
                c.opening, r.id AS run_id, r.request
           FROM chain c JOIN sessions s ON s.tenant_id = $1 AND s.scope_id = $3 AND s.id = c.id
           LEFT JOIN runs r ON r.tenant_id = $1 AND r.id = c.run_id`,
      [tenant.id, session.id, session.scopeId],
    );
    const sessions = new Map<string, Session>();
    const byThread = new Map<string, Session>();
    const runs = new Map<string, DelegatingRun>();
    const openings = new Map<string, Run["request"]>();
    for (const row of rows) {
      const s = rowToSession(row);
      sessions.set(s.id, s);
      byThread.set(s.threadRef, s);
      if (typeof row.run_id !== "string" || typeof row.request !== "string") continue;
      const request: Run["request"] = JSON.parse(row.request);
      runs.set(row.run_id, { id: row.run_id, sessionId: s.threadRef, request });
      if (row.opening) openings.set(s.threadRef, request);
    }
    return { sessions, byThread, runs, openings };
  };
}

export function createRunReads(pg: PgPool): RunReads {
  const { query: q } = pg;
  const reads: RunReads = {
    openingChain: openingChain(pg),

    async getByDedupKey(dedupKey, client) {
      const sql = `SELECT * FROM runs WHERE idempotency_key = $1`;
      const { rows } = client ? await client.query(sql, [dedupKey]) : await q(sql, [dedupKey]);
      return rows[0] ? rowToRun(rows[0]) : null;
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
