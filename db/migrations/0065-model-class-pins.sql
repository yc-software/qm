CREATE TEMP TABLE model_class_members (member text PRIMARY KEY, class text NOT NULL) ON COMMIT DROP;

INSERT INTO model_class_members VALUES
  ('claude-opus-5-5', 'claude-opus-latest'),
  ('claude-opus-5', 'claude-opus-latest'),
  ('claude-opus-4-8', 'claude-opus-latest'),
  ('claude-opus-4-7', 'claude-opus-latest'),
  ('claude-opus-4-6', 'claude-opus-latest'),
  ('claude-fable-5-2', 'claude-fable-latest'),
  ('claude-fable-5-1', 'claude-fable-latest'),
  ('claude-fable-5', 'claude-fable-latest'),
  ('claude-sonnet-5-5', 'claude-sonnet-latest'),
  ('claude-sonnet-5', 'claude-sonnet-latest'),
  ('claude-haiku-5-5', 'claude-haiku-latest'),
  ('claude-haiku-4-5', 'claude-haiku-latest'),
  ('gpt-6.2-sol', 'gpt-sol-latest'),
  ('gpt-6.1-sol', 'gpt-sol-latest'),
  ('gpt-6-sol', 'gpt-sol-latest'),
  ('gpt-5.6-sol', 'gpt-sol-latest'),
  ('gpt-6.1-terra', 'gpt-terra-latest'),
  ('gpt-5.6-terra', 'gpt-terra-latest'),
  ('gpt-6-luna', 'gpt-luna-latest'),
  ('gpt-5.6-luna', 'gpt-luna-latest'),
  ('gpt-6.2-sol-ultrafast', 'gpt-sol-ultrafast-latest'),
  ('gpt-6.1-sol-ultrafast', 'gpt-sol-ultrafast-latest'),
  ('gpt-6.3-astra', 'gpt-astra-latest'),
  ('gpt-6.2-astra', 'gpt-astra-latest'),
  ('gpt-6-astra', 'gpt-astra-latest'),
  ('gpt-6.2-astra-ultrafast', 'gpt-astra-ultrafast-latest'),
  ('gpt-6-astra-ultrafast', 'gpt-astra-ultrafast-latest');

CREATE FUNCTION pg_temp.model_class(id text) RETURNS text
  LANGUAGE sql STABLE
  AS $$
  SELECT COALESCE(
    (SELECT CASE WHEN starts_with(id, 'codex/') THEN 'codex/' ELSE '' END || m.class
       FROM model_class_members m
      WHERE m.member = CASE WHEN starts_with(id, 'codex/') THEN substr(id, 7) ELSE id END),
    id)
$$;

CREATE FUNCTION pg_temp.class_at(doc jsonb, path text[]) RETURNS jsonb
  LANGUAGE sql STABLE
  AS $$
  SELECT CASE
    WHEN jsonb_typeof(doc #> path) = 'string' THEN jsonb_set(doc, path, to_jsonb(pg_temp.model_class(doc #>> path)))
    ELSE doc
  END
$$;

CREATE FUNCTION pg_temp.try_jsonb(raw text) RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE
  AS $$
BEGIN
  RETURN raw::jsonb;
EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
  RETURN NULL;
END $$;

UPDATE base_model_configs b
   SET json = c.json
  FROM (SELECT tenant_id, id,
               pg_temp.class_at(pg_temp.class_at(pg_temp.class_at(pg_temp.class_at(json,
                 '{modelId}'), '{cronRuntime,modelId}'), '{subagentRuntime,modelId}'), '{appEditRuntime,modelId}') AS json
          FROM base_model_configs) c
 WHERE c.tenant_id = b.tenant_id AND c.id = b.id AND c.json <> b.json;

UPDATE crons c
   SET json = pg_temp.class_at(c.json, '{runtime,modelId}')
 WHERE pg_temp.class_at(c.json, '{runtime,modelId}') <> c.json;

UPDATE sessions s
   SET runtime = pg_temp.class_at(pg_temp.class_at(s.runtime, '{modelId}'), '{settingModelId}')
 WHERE s.runtime ?| ARRAY['modelId', 'settingModelId']
   AND pg_temp.class_at(pg_temp.class_at(s.runtime, '{modelId}'), '{settingModelId}') <> s.runtime;

UPDATE sessions s
   SET spawn_meta = pg_temp.class_at(pg_temp.try_jsonb(s.spawn_meta), '{model}')::text
 WHERE s.spawn_meta LIKE '%"model"%'
   AND pg_temp.class_at(pg_temp.try_jsonb(s.spawn_meta), '{model}') <> pg_temp.try_jsonb(s.spawn_meta);

UPDATE decision_rules r
   SET options = (SELECT json_object_agg(o.key, pg_temp.class_at(o.value, '{runtime,modelId}'))
                    FROM jsonb_each(r.options::jsonb) o)
 WHERE EXISTS (SELECT 1 FROM jsonb_each(r.options::jsonb) o
                WHERE pg_temp.class_at(o.value, '{runtime,modelId}') <> o.value);

UPDATE webui_model_configs w
   SET json = jsonb_set(w.json, '{ids}', c.ids)
  FROM (SELECT tenant_id, id,
               (SELECT jsonb_agg(v ORDER BY ord, added DESC)
                  FROM (SELECT e.value AS v, e.ordinality AS ord, false AS added
                          FROM jsonb_array_elements(json -> 'ids') WITH ORDINALITY e
                        UNION ALL
                        SELECT to_jsonb(m.class), min(e.ordinality), true
                          FROM jsonb_array_elements_text(json -> 'ids') WITH ORDINALITY e
                          JOIN model_class_members m ON m.member = e.value
                         WHERE NOT (json -> 'ids') ? m.class
                         GROUP BY m.class) entries) AS ids
          FROM webui_model_configs
         WHERE jsonb_typeof(json -> 'ids') = 'array' AND jsonb_array_length(json -> 'ids') > 0) c
 WHERE c.tenant_id = w.tenant_id AND c.id = w.id AND c.ids <> w.json -> 'ids';
