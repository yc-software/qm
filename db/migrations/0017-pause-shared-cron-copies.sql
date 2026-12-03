WITH changed AS (
  UPDATE crons
  SET json =
    CASE
      WHEN jsonb_typeof(json->'schedule'->'firstFireAt') = 'number'
        AND abs((json->'schedule'->>'firstFireAt')::numeric) > 8640000000000000
      THEN (
        CASE WHEN json ? 'sharedFrom' OR json ? 'forkedAt'
          THEN json || '{"sharedOrigin":{},"enabled":false}'::jsonb
          ELSE json || '{"enabled":false}'::jsonb
        END
      ) - 'nextFireAt' #- '{schedule,firstFireAt}'
      WHEN jsonb_typeof(json->'nextFireAt') = 'number'
        AND abs((json->>'nextFireAt')::numeric) > 8640000000000000
      THEN (
        CASE WHEN json ? 'sharedFrom' OR json ? 'forkedAt'
          THEN json || '{"sharedOrigin":{},"enabled":false}'::jsonb
          ELSE json
        END
      ) - 'nextFireAt'
      ELSE json || '{"sharedOrigin":{},"enabled":false}'::jsonb
    END
  WHERE json ? 'sharedFrom'
    OR json ? 'forkedAt'
    OR (jsonb_typeof(json->'nextFireAt') = 'number'
      AND abs((json->>'nextFireAt')::numeric) > 8640000000000000)
    OR (jsonb_typeof(json->'schedule'->'firstFireAt') = 'number'
      AND abs((json->'schedule'->>'firstFireAt')::numeric) > 8640000000000000)
  RETURNING tenant_id
)
UPDATE durable_map_versions SET v = v + 1
WHERE tbl = 'crons' AND tenant_id IN (SELECT tenant_id FROM changed);
