CREATE TABLE IF NOT EXISTS public.held_pushes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT held_pushes_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT held_pushes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.held_pushes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.held_pushes;
CREATE POLICY tenant_isolation ON public.held_pushes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_held_pushes() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM held_pushes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_held_pushes_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'held_pushes'::text FROM held_pushes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
