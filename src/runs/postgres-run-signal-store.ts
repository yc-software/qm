import { AsyncLocalStorage } from "node:async_hooks";
import { createPgPool } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { subscribePostgresChannel } from "../persistence/postgres-listener.ts";
import type {
  ChatInput,
  ChatInputSelector,
  RunSignal,
  RunSignalStore,
  SignalOutcome,
  SignalReplayOutcome,
} from "./run-signal-store.ts";
import { spokenByPerson } from "../core/turn-origin.ts";
import { claimRows } from "../tenants/claim.ts";

const CHANNEL = "run_signals";

export function chatInputs(selector: ChatInputSelector) {
  const watch = selector.kind === "watch";
  const since = `($4::jsonb->>'since')::bigint`;
  const threads = watch
    ? `($3::text[] || ARRAY(SELECT thread_ref FROM cron_fires WHERE tenant_id=$1 AND cron_id=($4::jsonb->>'cronId') AND fired_at>=${since}))`
    : `$3::text[]`;
  const interruption = `AND NOT COALESCE(
               request::jsonb @> '{"surface":"cron","origin":{"kind":"automation","fire":true}}'
               AND NOT (request::jsonb ? 'approval') AND NOT (request::jsonb->'origin' ? 'mixedAmbientBatch'),false)`;
  const signals = watch
    ? `(SELECT * FROM run_signals WHERE tenant_id=$1 AND consumed_at IS NULL
                 UNION ALL SELECT * FROM run_signals WHERE tenant_id=$1 AND created_at>=${since} AND consumed_at IS NOT NULL) s
             LEFT JOIN (SELECT id AS parent_id FROM runs WHERE tenant_id=$1 AND session_id=ANY(${threads})) parent ON parent_id=s.run_id
             WHERE (run_id=ANY($2::text[]) OR parent_id IS NOT NULL)`
    : `run_signals WHERE tenant_id=$1 AND run_id=ANY($2::text[] || ARRAY(SELECT id FROM active))`;
  const terminal = watch
    ? `SELECT id, seq, 'done', request::jsonb, created_at FROM runs r
           WHERE tenant_id=$1 AND session_id=ANY(${threads}) AND status IN ('done','failed') AND created_at >= ${since}
             AND NOT (id=ANY($2::text[])) ${interruption} LIMIT 1`
    : `SELECT id, seq, status, request::jsonb, created_at FROM runs
           JOIN jsonb_each_text($4::jsonb) t ON id=t.key AND turn_user_seq=t.value::bigint
           WHERE tenant_id=$1 AND session_id=($3::text[])[1] AND status='done' AND NOT (id=ANY($2::text[]))`;
  const sql = `WITH active AS (
           SELECT id, seq, status, request::jsonb AS req, created_at
           FROM runs r WHERE tenant_id=$1 AND session_id=ANY(${threads}) AND status IN ('pending','running')
             AND NOT (id=ANY($2::text[])) ${watch ? interruption : ""}
           UNION ALL (${terminal})
           ${
             watch
               ? `UNION ALL SELECT d.id,d.seq,CASE WHEN d.delivered_at IS NULL THEN 'pending' ELSE 'done' END,
               NULL::jsonb, GREATEST(d.created_at,d.delivered_at) FROM deliveries d
             WHERE d.tenant_id=$1 AND (d.delivered_at IS NULL OR GREATEST(d.created_at,d.delivered_at)>=${since}) AND d.destination->>'type'='web'
               AND d.destination->'webTranscript'->>'kind'='slack_reply'
               AND (d.destination->>'target'=ANY(${threads}) OR d.destination->'webTranscript'->>'sessionId' IN
                 (SELECT id FROM sessions WHERE tenant_id=$1 AND thread_ref=ANY(${threads})))
             UNION ALL SELECT i.session_id,i.seq,'done',NULL::jsonb,floor(extract(epoch FROM i.created_at)*1000)::bigint
             FROM sessions s JOIN items i ON i.tenant_id=s.tenant_id AND i.session_id=s.id
             WHERE s.tenant_id=$1 AND s.thread_ref=ANY(${threads}) AND s.thread_ref<>($3::text[])[1]
               AND i.kind IN ('UserMessage','SteeringMessage') AND i.created_at>=to_timestamp(${since}/1000.0)
               AND (i.body->>'speakerId' IS NOT NULL OR i.body @> '{"slackReplyReceipt":true}'
                 OR (i.kind='SteeringMessage' AND i.author IS NOT NULL))`
               : ""
           }
         ), inputs AS (
           SELECT id, run_id, CASE WHEN kind IN ('steer','abort') THEN kind ELSE 'unknown' END AS kind,
                  text, payload->>'ts' AS ts, consumed_at IS NULL AS pending,
                  payload->'request' AS req, payload->'request'->'origin' AS origin,
                  false AS queued, created_at, payload->>'scope' AS scope, payload->>'reason' AS reason, payload->>'queuedRunId' AS "queuedRunId",
                  payload->'botRunsOnly' AS "botRunsOnly", payload->>'queuedSeq' AS "queuedSeq",
                  CASE WHEN consumed_at IS NOT NULL AND replay_outcome->>'kind'='replayed' THEN replay_outcome->>'runId' END AS "replayedTo"
           FROM ${signals} AND kind <> 'client_result'
           UNION ALL
           SELECT seq, id, status, CASE WHEN status='done' THEN req->>'text' ELSE COALESCE(req->>'displayText',req->>'text') END, NULL, status<>'done', req, req->'origin', true, created_at, NULL, NULL, NULL, NULL, seq::text, NULL FROM active
         )
         SELECT run_id AS "runId", kind, text, ts, pending, scope, reason, "queuedRunId", "botRunsOnly", "queuedSeq", "replayedTo", created_at::float8 AS "createdAt", origin, req->>'surface' AS surface,
                req->'actor'->>(CASE WHEN queued THEN 'id' ELSE 'externalId' END) AS "actorId",
                req->'conversation'->>'threadRef' AS "threadRef", req->'conversation'->>'kind' AS "conversationKind",
                req->>'sessionSenderId' AS "sessionSenderId", req->>'delegatingRunId' AS "delegatingRunId",
                req->'approval' IS NOT NULL AS "isApproval", req->'botActor' AS "botActor",
                req->'envelopeWrapped' AS "envelopeWrapped", req->'proactiveOpener' AS "proactiveOpener",
                COALESCE(req->'attachments','[]'::jsonb) <> '[]'::jsonb AS attachments
         FROM inputs ${watch ? "LIMIT 1" : "ORDER BY queued, id"}`;
  return {
    sql,
    parameter: jsonbStringify(watch ? { since: selector.since, cronId: selector.cron.id } : selector.completed),
  };
}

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

    async chatSignals(tenant, runIds, threadRefs, selector = { kind: "live", completed: {} }) {
      const { sql, parameter } = chatInputs(selector);
      const rows = await pg.forTenant(tenant).q(sql, [tenant.id, runIds, threadRefs, parameter]);
      return rows as ChatInput[];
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
