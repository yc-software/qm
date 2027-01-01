CREATE TABLE IF NOT EXISTS public.deployment_thumbnails (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT deployment_thumbnails_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT deployment_thumbnails_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.deployment_thumbnails ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.deployment_thumbnails;
CREATE POLICY tenant_isolation ON public.deployment_thumbnails USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_deployment_thumbnails() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deployment_thumbnails WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_deployment_thumbnails_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deployment_thumbnails'::text FROM deployment_thumbnails WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
