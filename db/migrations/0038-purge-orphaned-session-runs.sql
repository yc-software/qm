SET LOCAL lock_timeout = '5s';

WITH candidates AS (
  SELECT
    r.tenant_id,
    r.id,
    r.session_id,
    r.turn_user_seq,
    CASE
      WHEN r.result IS NOT NULL AND replace(replace(r.result, '\\', '//'), '\u0000', '') IS JSON OBJECT
      THEN NULLIF(replace(replace(r.result, '\\', '//'), '\u0000', '')::jsonb ->> 'sessionId', '')
    END AS result_session_id
  FROM runs r
  WHERE r.status NOT IN ('pending', 'running')
),
orphans AS (
  SELECT c.tenant_id, c.id
  FROM candidates c
  WHERE (
    c.result_session_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM sessions s
      WHERE s.tenant_id = c.tenant_id
        AND (
          s.id = c.result_session_id
          OR (c.result_session_id = c.session_id AND s.thread_ref = c.session_id)
        )
    )
  ) OR (
    c.turn_user_seq IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM sessions s
      WHERE s.tenant_id = c.tenant_id
        AND s.thread_ref = c.session_id
    )
  )
),
gone_runs AS (
  DELETE FROM runs r
  USING orphans o
  WHERE r.tenant_id = o.tenant_id
    AND r.id = o.id
  RETURNING r.tenant_id, r.id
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
  AND sig.run_id = g.id;

DELETE FROM prompt_snapshots p
WHERE NOT EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.tenant_id = p.tenant_id
    AND s.id = p.id
);
