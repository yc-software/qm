import { AsyncLocalStorage } from "node:async_hooks";
import { createPgPool } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { subscribePostgresChannel } from "../persistence/postgres-listener.ts";
import type {
  ChatInput,
  RunSignal,
  RunSignalStore,
  SignalOutcome,
  SignalReplayOutcome,
  UnansweredBoundary,
} from "./run-signal-store.ts";
import { spokenByPerson } from "../core/turn-origin.ts";
import { ANCESTOR_STOP, PERSON_STOPS } from "../sessions/session-syscalls.ts";
import { claimRows } from "../tenants/claim.ts";

const CHANNEL = "run_signals";

const STOP_REASONS = PERSON_STOPS.map((reason) => `'${reason}'`).join(", ");

const STOPPED = `RECURSIVE asked AS (
           SELECT array_agg(r.id) AS ids, r.session_id, min(r.created_at) AS created_at, s.id AS root, s.scope_id FROM runs r
           JOIN sessions s ON s.tenant_id=$1 AND s.thread_ref=r.session_id
           WHERE r.tenant_id=$1 AND r.id=ANY(($2::text[])[1] || ($2::text[])[3:]) GROUP BY r.session_id, s.id, s.scope_id
         ), stopped AS (
           SELECT s.id AS stop, COALESCE(r.created_at, s.created_at) AS created_at,
                  CASE WHEN r.id IS NULL AND s.payload->'delegatingRunId' IS NULL THEN own.thread_ref END AS resumed, CASE WHEN own.id=root
                    OR (own.parent_session_id=root AND s.payload->>'reason'='${ANCESTOR_STOP}') THEN ids[1]
                    ELSE COALESCE(r.id, s.payload->>'delegatingRunId') END AS source
           FROM asked
           JOIN run_signals s ON s.tenant_id=$1 AND s.kind='abort' AND s.created_at >= asked.created_at
             AND s.payload->>'reason' IN (${STOP_REASONS}) AND s.payload->'botRunsOnly' IS DISTINCT FROM 'true'
           LEFT JOIN runs r ON r.tenant_id=$1 AND r.id=s.run_id
           JOIN sessions own ON own.tenant_id=$1 AND own.thread_ref=COALESCE(r.session_id, s.payload->>'threadRef')
             AND (own.scope_id=asked.scope_id OR asked.scope_id LIKE 'group:web:%')
           UNION
           SELECT t.stop, r.created_at, r.resumed, r.source FROM stopped t CROSS JOIN asked CROSS JOIN LATERAL (
             SELECT created_at, CASE WHEN req->'delegatingRunId' IS NULL AND session_id<>asked.session_id THEN session_id END AS resumed,
                    COALESCE(req->>'delegatingRunId', CASE WHEN session_id=asked.session_id
                      AND (req->'approval' IS NOT NULL OR req->'origin'->>'kind' IS DISTINCT FROM 'human') THEN ids[1] END) AS source
             FROM (SELECT session_id, created_at, request::jsonb AS req FROM runs WHERE tenant_id=$1 AND id=t.source AND NOT (id=ANY(ids)) OFFSET 0) w
             UNION ALL
             SELECT DISTINCT t.created_at, NULL, request::jsonb->>'delegatingRunId' FROM runs
             WHERE tenant_id=$1 AND session_id=t.resumed AND created_at BETWEEN asked.created_at AND t.created_at
           ) r
         ), `;

const chatInputs = (
  turns: string,
  signaled = "run_id=ANY(ARRAY(SELECT id FROM active))",
  stops = "",
) => `WITH ${stops}active AS (
           ${turns}
         ), inputs AS (
           SELECT id, run_id, CASE WHEN kind IN ('steer','abort') THEN kind ELSE 'unknown' END AS kind,
                  text, payload->>'ts' AS ts, consumed_at IS NULL AS pending,
                  payload->'request' AS req, payload->'request'->'origin' AS origin,
                  false AS queued, created_at, payload->>'scope' AS scope, payload->>'reason' AS reason, payload->>'queuedRunId' AS "queuedRunId",
                  payload->'botRunsOnly' AS "botRunsOnly", payload->>'queuedSeq' AS "queuedSeq",
                  CASE WHEN consumed_at IS NOT NULL AND replay_outcome->>'kind'='replayed' THEN replay_outcome->>'runId' END AS "replayedTo"
           FROM run_signals WHERE tenant_id=$1 AND kind <> 'client_result'
             AND (${signaled})
             AND NOT ((kind='abort' OR COALESCE(replay_outcome->>'kind'='replayed' AND replay_outcome->>'runId'<>'',false))
                      AND run_id=ANY(ARRAY(SELECT id FROM active WHERE status='earlier')))
           UNION ALL
           SELECT seq, id, status, CASE WHEN status='done' OR id=ANY($2::text[]) THEN req->>'text' ELSE COALESCE(req->>'displayText',req->>'text') END, NULL, status IN ('pending','running'), req, req->'origin', true, created_at, NULL, NULL, NULL, NULL, seq::text, NULL FROM active
         )
         SELECT id::float8 AS id, queued, run_id AS "runId", kind, text, ts, pending, scope, reason, "queuedRunId", "botRunsOnly", "queuedSeq", "replayedTo", created_at::float8 AS "createdAt", origin, req->>'surface' AS surface,
                req->'actor'->>(CASE WHEN queued THEN 'id' ELSE 'externalId' END) AS "actorId",
                req->'conversation'->>'threadRef' AS "threadRef", req->'conversation'->>'kind' AS "conversationKind",
                req->>'sessionSenderId' AS "sessionSenderId", req->>'delegatingRunId' AS "delegatingRunId",
                req->'approval' IS NOT NULL AS "isApproval", req->'botActor' AS "botActor",
                req->'envelopeWrapped' AS "envelopeWrapped", req->>'displayText' AS "displayText", req->'typedOn' AS "typedOn", req->'proactiveOpener' AS "proactiveOpener",
                COALESCE(req->'attachments','[]'::jsonb) <> '[]'::jsonb AS attachments
         FROM inputs ORDER BY queued, id`;

export const CHAT_INPUTS = chatInputs(
  `SELECT id, seq, status, request::jsonb AS req, created_at
           FROM runs WHERE tenant_id=$1 AND session_id=ANY($3::text[]) AND status IN ('pending','running')
             AND NOT (id=ANY(($2::text[])[1:2]))
           UNION ALL
           SELECT id, seq, status, request::jsonb, created_at FROM runs
           JOIN jsonb_each_text($4::jsonb) t ON id=t.key AND turn_user_seq=t.value::bigint
           WHERE tenant_id=$1 AND session_id=($3::text[])[1]
             AND id IS DISTINCT FROM ($2::text[])[1] AND (status='done' OR (status='running' AND id=($2::text[])[2]))`,
  `run_id=ANY(($2::text[])[1:2] || ARRAY(SELECT id FROM active)) OR (kind='abort' AND run_id=ANY($2::text[]))
               OR id IN (SELECT stop FROM stopped CROSS JOIN asked WHERE source=ANY(ids))`,
  STOPPED,
);

const TURN_INPUTS = chatInputs(
  `SELECT id, seq, 'done' AS status, request::jsonb AS req, created_at FROM runs WHERE tenant_id=$1 AND id=ANY($2::text[])`,
);

const unansweredTurns = (askedAt: string) => `
           FROM runs r, (SELECT seq FROM runs WHERE tenant_id=$1 AND id=($2::text[])[1]) reply
           WHERE r.tenant_id=$1 AND r.session_id=($3::text[])[1] AND r.status IN ('done','failed') AND r.turn_user_seq IS NULL
             AND (r.seq > reply.seq OR r.created_at > ${askedAt}::bigint) AND NOT (r.id=ANY($2::text[]))`;

export const unansweredBoundary = (askedAt: string) => `
         SELECT jsonb_build_object('through',max(t.seq),'digest',
                  md5(string_agg(concat_ws(':',t.id,s.id,s.consumed_at,s.replay_outcome),',' ORDER BY t.seq,s.id))) AS boundary
         FROM (SELECT r.id, r.seq ${unansweredTurns(askedAt)}) t
         LEFT JOIN run_signals s ON s.tenant_id=$1 AND s.run_id=t.id AND s.kind <> 'client_result'`;

const UNANSWERED_PAGE = chatInputs(
  `SELECT r.id, r.seq, CASE WHEN r.seq > reply.seq THEN 'unrecorded' ELSE 'earlier' END AS status, r.request::jsonb AS req, r.created_at
           ${unansweredTurns("$4")} AND r.seq > $5 AND r.seq <= $6
           ORDER BY r.seq LIMIT 100`,
);

export function createPostgresRunSignalStore(connectionString: string): RunSignalStore {
  const pg = createPgPool(connectionString);
  const q = pg.query;

  const listeners = new Map<string, Set<() => void>>();
  let stopListening: (() => Promise<void>) | null = null;
  let closed = false;
  let cleanup = Promise.resolve();

  function ring(runId: string): void {
    for (const cb of listeners.get(runId) ?? []) cb();
  }

  function dropListenClient() {
    const stop = stopListening;
    stopListening = null;
    if (stop) cleanup = Promise.all([cleanup, stop()]).then(() => {});
  }

  function ensureListening() {
    if (closed || stopListening || listeners.size === 0) return;
    stopListening = subscribePostgresChannel(connectionString, CHANNEL, ring, () => {
      for (const runId of listeners.keys()) ring(runId);
    });
  }

  return {
    async send(runId, signal) {
      const { rows } = await q(
        `WITH ins AS (
           INSERT INTO run_signals(run_id, kind, text, payload, created_at, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
           RETURNING id
         )
         SELECT id, pg_notify('${CHANNEL}', $1) FROM ins`,
        [
          runId,
          signal.kind,
          signal.text === undefined ? null : pgTextSafe(signal.text),
          jsonbStringify(signal),
          Date.now(),
          signal.dedupeKey ?? null,
        ],
      );
      return rows[0] ? String(rows[0].id) : undefined;
    },

    async runForDedupeKey(dedupeKey) {
      const { rows } = await q(`SELECT run_id FROM run_signals WHERE dedupe_key = $1 LIMIT 1`, [dedupeKey]);
      return rows[0]?.run_id as string | undefined;
    },

    async steerAuthors(runId) {
      const { rows } = await q(`SELECT payload FROM run_signals WHERE run_id=$1 AND kind='steer'`, [runId]);
      const ids = rows
        .map((r) => (r.payload as RunSignal).request)
        .filter((request) => request?.origin && spokenByPerson(request.origin))
        .map((request) => request?.actor?.externalId)
        .filter((id): id is string => typeof id === "string" && id !== "");
      return [...new Set(ids)];
    },

    async chatSignals(tenant, runIds, threadRefs, completed = {}) {
      const rows = await pg
        .forTenant(tenant)
        .q(CHAT_INPUTS, [tenant.id, runIds, threadRefs, jsonbStringify(completed)]);
      return rows as ChatInput[];
    },

    async turnInputs(tenant, runIds) {
      if (!runIds.length) return [];
      return (await pg.forTenant(tenant).q(TURN_INPUTS, [tenant.id, runIds])) as ChatInput[];
    },

    async unanswered(tenant, runIds, threadRefs, askedAt) {
      const db = pg.forTenant(tenant);
      const about = [tenant.id, runIds, threadRefs, askedAt];
      const [row] = await db.q(unansweredBoundary("$4"), about);
      const boundary = row!.boundary as UnansweredBoundary;
      const through = boundary.through ?? 0;
      const inputs: ChatInput[] = [];
      for (let after = 0; after < through;) {
        const page = (await db.q(UNANSWERED_PAGE, [...about, after, through])) as ChatInput[];
        inputs.push(...page);
        after = Number(page.at(-1)?.queuedSeq ?? through);
      }
      return { inputs, boundary };
    },

    async pending(runId) {
      const { rows } = await q(
        "SELECT id, payload FROM run_signals WHERE run_id=$1 AND consumed_at IS NULL ORDER BY id",
        [runId],
      );
      return rows.map((row) => ({ id: String(row.id), signal: row.payload as RunSignal }));
    },
    async acknowledge(runId, id, replayOutcome) {
      await q(
        "UPDATE run_signals SET consumed_at=$3, replay_outcome=COALESCE($4::jsonb, replay_outcome) WHERE run_id=$1 AND id=$2 AND consumed_at IS NULL",
        [runId, id, Date.now(), replayOutcome ? jsonbStringify(replayOutcome) : null],
      );
    },

    async outcome(runId, ref): Promise<SignalOutcome | undefined> {
      const { rows } = await q(
        `SELECT id, consumed_at, replay_outcome, payload->'request'->'conversation'->>'threadRef' AS thread_ref FROM run_signals WHERE run_id=$1 AND ${"id" in ref ? "id" : "dedupe_key"}=$2`,
        [runId, "id" in ref ? ref.id : ref.dedupeKey],
      );
      const row = rows[0];
      if (!row) return undefined;
      const id = String(row.id);
      const threadRef = typeof row.thread_ref === "string" && row.thread_ref ? { threadRef: row.thread_ref } : {};
      if (row.consumed_at == null) return { id, status: "pending", ...threadRef };
      if (row.replay_outcome == null) return { id, status: "consumed", ...threadRef };
      const stored = row.replay_outcome as SignalReplayOutcome;
      if (stored.kind === "replayed")
        return { id, status: "replayed", ...(stored.runId ? { runId: stored.runId } : {}), ...threadRef };
      if (stored.kind === "result") return { id, status: "result", result: stored.result, ...threadRef };
      return { id, status: "dropped", ...threadRef };
    },

    pendingRuns: () => claimRows(pg, "claim_signaled_runs"),

    async prune(olderThanMs) {
      await claimRows(pg, "claim_pruned_signals", [Date.now() - olderThanMs]);
    },

    onSignal(runId, cb) {
      const bound = AsyncLocalStorage.bind(cb);
      const set = listeners.get(runId) ?? new Set();
      set.add(bound);
      listeners.set(runId, set);
      ensureListening();
      return () => {
        set.delete(bound);
        if (set.size === 0) listeners.delete(runId);
        if (listeners.size === 0) dropListenClient();
      };
    },

    async close() {
      closed = true;
      dropListenClient();
      await cleanup;
      await pg.close();
    },
  };
}
