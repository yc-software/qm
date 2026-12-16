import { AsyncLocalStorage } from "node:async_hooks";
import { createPgPool, type Rows } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { subscribePostgresChannel } from "../persistence/postgres-listener.ts";
import type {
  ChatInput,
  RunSignal,
  RunSignalKind,
  RunSignalStore,
  SignalOutcome,
  SignalReplayOutcome,
} from "./run-signal-store.ts";
import { spokenByPerson } from "../core/turn-origin.ts";
import { claimRows } from "../tenants/claim.ts";

const CHANNEL = "run_signals";

const CHAT_INPUTS = `WITH active AS (
           SELECT id, seq, status, request::jsonb AS req, created_at
           FROM runs WHERE tenant_id=$1 AND session_id=ANY($3::text[]) AND status IN ('pending','running')
             AND NOT (id=ANY($2::text[]))
         ), inputs AS (
           SELECT id, run_id, CASE WHEN kind IN ('steer','abort') THEN kind ELSE 'unknown' END AS kind,
                  text, payload->>'ts' AS ts, consumed_at IS NULL AS pending,
                  payload->'request' AS req, payload->'request'->'origin' AS origin,
                  false AS queued, created_at, payload->>'scope' AS scope, payload->>'reason' AS reason, payload->>'queuedRunId' AS "queuedRunId",
                  payload->'botRunsOnly' AS "botRunsOnly", payload->>'queuedSeq' AS "queuedSeq",
                  CASE WHEN consumed_at IS NOT NULL AND replay_outcome->>'kind'='replayed' THEN replay_outcome->>'runId' END AS "replayedTo"
           FROM run_signals WHERE tenant_id=$1 AND kind <> 'client_result'
             AND run_id=ANY($2::text[] || ARRAY(SELECT id FROM active))
           UNION ALL
           SELECT seq, id, status, COALESCE(req->>'displayText',req->>'text'), NULL, true, req, req->'origin', true, created_at, NULL, NULL, NULL, NULL, seq::text, NULL FROM active
         )
         SELECT run_id AS "runId", kind, text, ts, pending, scope, reason, "queuedRunId", "botRunsOnly", "queuedSeq", "replayedTo", created_at::float8 AS "createdAt", origin, req->>'surface' AS surface,
                req->'actor'->>(CASE WHEN queued THEN 'id' ELSE 'externalId' END) AS "actorId",
                req->'conversation'->>'threadRef' AS "threadRef", req->'conversation'->>'kind' AS "conversationKind",
                req->>'sessionSenderId' AS "sessionSenderId", req->>'delegatingRunId' AS "delegatingRunId",
                req->'approval' IS NOT NULL AS "isApproval", req->'botActor' AS "botActor",
                req->'envelopeWrapped' AS "envelopeWrapped", req->'proactiveOpener' AS "proactiveOpener",
                COALESCE(req->'attachments','[]'::jsonb) <> '[]'::jsonb AS attachments
         FROM inputs ORDER BY queued, id`;

function toSignals(rows: Rows): RunSignal[] {
  return rows
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((r): RunSignal =>
      r.payload != null
        ? (r.payload as RunSignal)
        : {
            kind: r.kind as RunSignalKind,
            ...(r.text != null ? { text: r.text as string } : {}),
          },
    );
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
      const { rows } = await q(
        `SELECT payload FROM run_signals WHERE run_id=$1 AND kind='steer' AND payload IS NOT NULL`,
        [runId],
      );
      const ids = rows
        .map((r) => (r.payload as RunSignal).request)
        .filter((request) => request?.origin && spokenByPerson(request.origin))
        .map((request) => request?.actor?.externalId)
        .filter((id): id is string => typeof id === "string" && id !== "");
      return [...new Set(ids)];
    },

    async chatSignals(tenant, runIds, threadRefs) {
      const rows = await pg.forTenant(tenant).q(CHAT_INPUTS, [tenant.id, runIds, threadRefs]);
      return rows as ChatInput[];
    },

    async claimChatMerge(tenant, runIds, threadRefs, expected, key) {
      const [row] = await pg.forTenant(tenant).q(
        `WITH current_inputs AS (${CHAT_INPUTS}),
         checked AS (SELECT COALESCE(jsonb_agg(i),'[]'::jsonb) = $4::jsonb AS unchanged FROM current_inputs i),
         claimed AS (
           INSERT INTO idempotency(tenant_id,id,json)
           SELECT $1,$5,$6::jsonb FROM checked WHERE unchanged
           ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id
         ) SELECT unchanged, EXISTS(SELECT 1 FROM claimed) AS claimed FROM checked`,
        [tenant.id, runIds, threadRefs, jsonbStringify(expected), key, jsonbStringify({ key, at: Date.now() })],
      );
      if (row!.claimed === true) return "claimed";
      return row!.unchanged === true ? "used" : "changed";
    },

    async pending(runId) {
      const { rows } = await q(
        "SELECT id, kind, text, payload FROM run_signals WHERE run_id=$1 AND consumed_at IS NULL ORDER BY id",
        [runId],
      );
      return rows.map((row) => ({ id: String(row.id), signal: toSignals([row])[0]! }));
    },
    async acknowledge(runId, id, replayOutcome) {
      await q(
        "UPDATE run_signals SET consumed_at=$3, replay_outcome=COALESCE($4::jsonb, replay_outcome) WHERE run_id=$1 AND id=$2 AND consumed_at IS NULL",
        [runId, id, Date.now(), replayOutcome ? jsonbStringify(replayOutcome) : null],
      );
    },

    async outcome(runId, ref): Promise<SignalOutcome | undefined> {
      const { rows } = await q(
        "id" in ref
          ? "SELECT id, consumed_at, replay_outcome, payload->'request'->'conversation'->>'threadRef' AS thread_ref FROM run_signals WHERE run_id=$1 AND id=$2"
          : "SELECT id, consumed_at, replay_outcome, payload->'request'->'conversation'->>'threadRef' AS thread_ref FROM run_signals WHERE run_id=$1 AND dedupe_key=$2",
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
