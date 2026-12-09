WITH gone_runs AS (
  DELETE FROM runs r
   WHERE r.status NOT IN ('pending', 'running')
     AND (
       (
         r.result IS NOT NULL
         AND NULLIF(r.result::jsonb ->> 'sessionId', '') IS NOT NULL
         AND r.result::jsonb ->> 'sessionId' <> r.session_id
         AND NOT EXISTS (
           SELECT 1 FROM sessions s
            WHERE s.tenant_id = r.tenant_id
              AND s.id = r.result::jsonb ->> 'sessionId'
         )
       )
       OR (
         r.turn_user_seq IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM sessions s
            WHERE s.tenant_id = r.tenant_id
              AND s.thread_ref = r.session_id
         )
       )
     )
  RETURNING tenant_id, id
),
gone_activity AS (
  DELETE FROM run_activity a
   USING gone_runs g
   WHERE a.tenant_id = g.tenant_id
     AND a.run_id = g.id
)
DELETE FROM run_signals sig
 USING gone_runs g
 WHERE sig.tenant_id = g.tenant_id
   AND sig.run_id = g.id
   AND sig.consumed_at IS NULL;

DELETE FROM prompt_snapshots p
 WHERE NOT EXISTS (
   SELECT 1 FROM sessions s
    WHERE s.tenant_id = p.tenant_id
      AND s.id = p.id
 );
