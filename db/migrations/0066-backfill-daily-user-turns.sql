WITH history AS (
  SELECT tenant_id, author, (created_at AT TIME ZONE 'UTC')::date AS day, COUNT(*) AS turns
    FROM items
   WHERE qm_authored_user_turn(author, kind, body)
   GROUP BY 1, 2, 3
), delta AS MATERIALIZED (
  SELECT tenant_id, author, day, COALESCE(h.turns, 0) - COALESCE(d.turns, 0) AS turns
    FROM history h FULL JOIN daily_user_turns d USING (tenant_id, author, day)
)
INSERT INTO daily_user_turns (tenant_id, author, day, turns)
SELECT tenant_id, author, day, turns FROM delta WHERE turns <> 0 ORDER BY tenant_id, author, day
ON CONFLICT (tenant_id, author, day) DO UPDATE SET turns = daily_user_turns.turns + EXCLUDED.turns;

DELETE FROM daily_user_turns WHERE turns = 0;
