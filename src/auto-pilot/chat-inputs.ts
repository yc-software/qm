import { USER_KINDS } from "../sessions/items.ts";
import { jsonbStringify } from "../util/text.ts";
import type { ChatInputSelector } from "../runs/run-signal-store.ts";

export function chatInputs(selector: ChatInputSelector) {
  const watch = selector.kind === "watch";
  const since = `($4::jsonb->>'since')::bigint`;
  const fireThreads = watch
    ? `fire_threads AS MATERIALIZED (SELECT thread_ref FROM cron_fires WHERE tenant_id=$1 AND cron_id=($4::jsonb->>'cronId') AND fired_at>=${since}),`
    : "";
  const threads = watch ? `($3::text[] || ARRAY(SELECT thread_ref FROM fire_threads))` : `$3::text[]`;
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
  const sql = `WITH ${fireThreads} active AS (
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
               AND i.kind IN ${USER_KINDS} AND i.created_at>=to_timestamp(${since}/1000.0)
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
