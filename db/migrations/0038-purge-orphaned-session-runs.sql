SET LOCAL lock_timeout = '5s';

WITH candidates AS (
  SELECT
    r.tenant_id,
    r.id,
    r.session_id,
    r.turn_user_seq,
    CASE
      WHEN r.result IS NOT NULL AND pg_input_is_valid(r.result, 'jsonb') THEN
        CASE
          WHEN jsonb_typeof(r.result::jsonb) = 'object'
          THEN NULLIF(r.result::jsonb ->> 'sessionId', '')
        END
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
)
DELETE FROM runs r
USING orphans o
WHERE r.tenant_id = o.tenant_id
  AND r.id = o.id;

DELETE FROM run_activity a
WHERE NOT EXISTS (
  SELECT 1 FROM runs r
  WHERE r.tenant_id = a.tenant_id
    AND r.id = a.run_id
);

DELETE FROM run_signals sig
WHERE NOT EXISTS (
  SELECT 1 FROM runs r
  WHERE r.tenant_id = sig.tenant_id
    AND r.id = sig.run_id
);

DELETE FROM prompt_snapshots p
WHERE NOT EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.tenant_id = p.tenant_id
    AND s.id = p.id
);
