SET LOCAL lock_timeout = '5s';

WITH cleared AS (
  UPDATE public.deployments
     SET json = json - 'public'
   WHERE json ? 'public'
     AND COALESCE(json ->> 'ownerScopeId', '') NOT LIKE 'personal:_%'
  RETURNING tenant_id
)
INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'deployments', 1
  FROM cleared
ORDER BY tenant_id
ON CONFLICT (tenant_id, tbl) DO UPDATE
  SET v = public.durable_map_versions.v + 1;
