SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_tenants uuid[];
BEGIN
  WITH bumped AS (
    INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
    SELECT DISTINCT tenant_id, 'deployments', 1
      FROM public.deployments
     WHERE json ? 'public'
       AND COALESCE(json ->> 'ownerScopeId', '') NOT LIKE 'personal:_%'
     ORDER BY tenant_id
    ON CONFLICT (tenant_id, tbl) DO UPDATE
      SET v = public.durable_map_versions.v + 1
    RETURNING tenant_id
  )
  SELECT array_agg(tenant_id) INTO v_tenants FROM bumped;

  IF v_tenants IS NOT NULL THEN
    WITH cleared AS (
      UPDATE public.deployments
         SET json = json - 'public'
       WHERE tenant_id = ANY(v_tenants)
         AND json ? 'public'
         AND COALESCE(json ->> 'ownerScopeId', '') NOT LIKE 'personal:_%'
      RETURNING tenant_id, id, COALESCE(json ->> 'ownerScopeId', '') AS owner_scope_id
    )
    INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, detail)
    SELECT tenant_id,
           (EXTRACT(EPOCH FROM now()) * 1000)::bigint,
           'system:migration',
           'deploy_public_disable',
           'deployment:' || id,
           owner_scope_id,
           'cleared: migration removed public link from non-personal app'
      FROM cleared;
  END IF;
END $$;
