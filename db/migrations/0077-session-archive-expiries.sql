CREATE TABLE public.session_archive_expiries (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id text NOT NULL,
    json jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

ALTER TABLE public.session_archive_expiries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.session_archive_expiries USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());

CREATE FUNCTION public.claim_session_archive_expiries() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM session_archive_expiries WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_session_archive_expiries_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_archive_expiries'::text FROM session_archive_expiries WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.qm_tenant_for_sandbox(key text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $lookup$
    SELECT (array_agg(DISTINCT tenant_id))[1] FROM sandbox_resources WHERE id = $1
    HAVING count(DISTINCT tenant_id) = 1
  $lookup$;
