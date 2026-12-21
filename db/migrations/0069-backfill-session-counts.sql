WITH history AS (
  SELECT tenant_id, COUNT(*) AS sessions FROM sessions GROUP BY tenant_id
), delta AS MATERIALIZED (
  SELECT tenant_id, COALESCE(h.sessions, 0) - COALESCE(c.sessions, 0) AS sessions
    FROM history h FULL JOIN session_counts c USING (tenant_id)
)
INSERT INTO session_counts (tenant_id, sessions)
SELECT tenant_id, sessions FROM delta WHERE sessions <> 0 ORDER BY tenant_id
ON CONFLICT (tenant_id) DO UPDATE SET sessions = session_counts.sessions + EXCLUDED.sessions;

DELETE FROM session_counts WHERE sessions = 0;
