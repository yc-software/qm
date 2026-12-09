UPDATE soul_configs
SET json = json || jsonb_build_object('replacesShared', true)
  || CASE WHEN jsonb_typeof(json->'history') = 'array' THEN jsonb_build_object('history', COALESCE((
    SELECT jsonb_agg(revision.value || jsonb_build_object('replacesShared', true) ORDER BY revision.ordinality)
    FROM jsonb_array_elements(json->'history') WITH ORDINALITY AS revision(value, ordinality)
  ), '[]'::jsonb)) ELSE '{}'::jsonb END
WHERE starts_with(id, 'org:');

UPDATE soul_history
SET json = json || jsonb_build_object('replacesShared', true)
WHERE starts_with(json->>'scopeId', 'org:');
