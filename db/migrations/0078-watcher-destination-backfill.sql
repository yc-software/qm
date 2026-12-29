WITH updated AS (
  UPDATE public.watchers
  SET json = jsonb_set(
    json,
    '{destination}',
    jsonb_build_object(
      'type', 'principal',
      'target', json->>'owner',
      'audienceScopeId', json->>'ownerScopeId',
      'onBehalfOf', json->>'owner'
    ),
    true
  )
  WHERE NOT (json ? 'destination')
    AND json ? 'owner'
    AND json ? 'ownerScopeId'
  RETURNING tenant_id
)
INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'watchers', 1 FROM updated
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
