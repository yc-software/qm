SET LOCAL lock_timeout = '5s';

WITH folded AS (
  SELECT c.tenant_id, c.id, (
    SELECT jsonb_agg(pick.revision ORDER BY (pick.revision->>'version')::numeric DESC)
    FROM (
      SELECT DISTINCT ON (candidate.revision->'version') candidate.revision
      FROM (
        SELECT embedded.value AS revision, 0 AS rank, '' AS source_id
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(c.json->'history') = 'array' THEN c.json->'history' ELSE '[]'::jsonb END
        ) AS embedded
        UNION ALL
        SELECT h.json, 1, h.id
        FROM public.soul_history h
        WHERE h.tenant_id = c.tenant_id AND h.json->>'scopeId' = c.json->>'scopeId'
        UNION ALL
        SELECT jsonb_strip_nulls(jsonb_build_object(
          'scopeId', c.json->'scopeId',
          'content', c.json->'content',
          'version', c.json->'version',
          'updatedAt', COALESCE(c.json->'updatedAt', '0'::jsonb),
          'updatedBy', NULLIF(c.json->'updatedBy', '""'::jsonb)
        )), 2, ''
      ) AS candidate
      ORDER BY candidate.revision->'version', candidate.rank, candidate.source_id
    ) AS pick
  ) AS history
  FROM public.soul_configs c
),
changed AS (
  UPDATE public.soul_configs c
  SET json = c.json || jsonb_build_object('history', f.history)
  FROM folded f
  WHERE c.tenant_id = f.tenant_id AND c.id = f.id AND c.json->'history' IS DISTINCT FROM f.history
  RETURNING c.tenant_id
)
INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'soul_configs', 1 FROM changed
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
