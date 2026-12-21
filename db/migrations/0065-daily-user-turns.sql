SET LOCAL lock_timeout = '5s';

CREATE TABLE daily_user_turns (
  tenant_id uuid NOT NULL DEFAULT qm_bound_tenant() REFERENCES tenants(id),
  author text NOT NULL,
  day date NOT NULL,
  turns bigint NOT NULL,
  PRIMARY KEY (tenant_id, author, day)
);

ALTER TABLE daily_user_turns ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON daily_user_turns USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());

CREATE FUNCTION qm_user_turn(kind item_kind, body jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT kind IN ('UserMessage','SteeringMessage') AND NOT (body @> '{"overheard":true}')
$$;

CREATE FUNCTION qm_authored_user_turn(author text, kind item_kind, body jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT author IS NOT NULL AND author NOT LIKE 'system:%' AND qm_user_turn(kind, body)
$$;

CREATE FUNCTION adjust_daily_user_turns() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  total daily_user_turns%ROWTYPE;
BEGIN
  FOR total IN
    INSERT INTO daily_user_turns (tenant_id, author, day, turns)
    SELECT tenant_id, author, (created_at AT TIME ZONE 'UTC')::date, CASE WHEN TG_OP = 'INSERT' THEN COUNT(*) ELSE -COUNT(*) END
      FROM changed WHERE qm_authored_user_turn(author, kind, body)
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    ON CONFLICT (tenant_id, author, day) DO UPDATE SET turns = daily_user_turns.turns + EXCLUDED.turns
    RETURNING *
  LOOP
    IF total.turns = 0 THEN
      DELETE FROM daily_user_turns WHERE tenant_id = total.tenant_id AND author = total.author AND day = total.day;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER items_count_turn AFTER INSERT ON items REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION adjust_daily_user_turns();
CREATE TRIGGER items_remove_turn AFTER DELETE ON items REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION adjust_daily_user_turns();
