CREATE UNIQUE INDEX tenants_ando_workspace_uidx ON public.tenants ((settings #>> '{ando,workspaceId}'))
  WHERE settings ? 'ando';

CREATE FUNCTION public.qm_tenant_for_ando_workspace(key text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp'
  AS $$
    SELECT t.id FROM public.tenants t
    WHERE t.settings #>> '{ando,workspaceId}' = key AND t.id IN (SELECT public.qm_serving_tenants())
  $$;
