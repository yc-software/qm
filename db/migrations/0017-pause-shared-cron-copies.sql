WITH flagged AS (
  SELECT
    tenant_id,
    id,
    (json ? 'sharedFrom' OR json ? 'forkedAt') AS copy,
    (jsonb_typeof(json->'schedule'->'firstFireAt') = 'number'
      AND abs((json->'schedule'->>'firstFireAt')::numeric) > 8640000000000000) AS first_out,
    (jsonb_typeof(json->'nextFireAt') = 'number'
      AND abs((json->>'nextFireAt')::numeric) > 8640000000000000) AS next_out
  FROM crons
),
changed AS (
  UPDATE crons c
  SET json = (
    c.json
    || CASE WHEN f.copy
      THEN jsonb_build_object(
        'enabled', false,
        'sharedOrigin', COALESCE(
          c.json->'sharedOrigin',
          (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'ownerScopeId', s.json->'ownerScopeId',
              'personaId', CASE WHEN s.json->>'ownerScopeId' LIKE 'persona:%'
                THEN to_jsonb(substr(s.json->>'ownerScopeId', 9))
              END
            ))
            FROM crons s
            WHERE s.tenant_id = c.tenant_id AND s.id = c.json->>'sharedFrom'
          ),
          '{}'::jsonb
        )
      )
      ELSE '{}'::jsonb
    END
    || CASE
      WHEN f.first_out IS NOT TRUE THEN '{}'::jsonb
      WHEN c.json->'schedule' ? 'everyMs' OR c.json->'schedule' ? 'cron' THEN '{"enabled":false}'::jsonb
      ELSE '{"enabled":false,"archived":true}'::jsonb
    END
  )
    #- CASE WHEN f.first_out OR f.next_out THEN '{nextFireAt}'::text[] ELSE '{}'::text[] END
    #- CASE WHEN f.first_out THEN '{schedule,firstFireAt}'::text[] ELSE '{}'::text[] END
  FROM flagged f
  WHERE f.tenant_id = c.tenant_id
    AND f.id = c.id
    AND (f.copy OR f.first_out OR f.next_out)
  RETURNING c.tenant_id
)
UPDATE durable_map_versions SET v = v + 1
WHERE tbl = 'crons' AND tenant_id IN (SELECT tenant_id FROM changed);
