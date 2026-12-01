import { AsyncLocalStorage } from "node:async_hooks";
import { createPgPool, type Rows } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { subscribePostgresChannel } from "../persistence/postgres-listener.ts";
import type {
  RunSignal,
  RunSignalKind,
  RunSignalStore,
  SignalOutcome,
  SignalReplayOutcome,
} from "./run-signal-store.ts";
import { spokenByPerson } from "../core/turn-origin.ts";
import { claimRows } from "../tenants/claim.ts";

const CHANNEL = "run_signals";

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
