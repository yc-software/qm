CREATE TABLE IF NOT EXISTS public.render_sandbox_namespace (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT render_sandbox_namespace_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT render_sandbox_namespace_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.render_sandbox_namespace ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.render_sandbox_namespace;
CREATE POLICY tenant_isolation ON public.render_sandbox_namespace USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_render_sandbox_namespace() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_sandbox_namespace WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_render_sandbox_namespace_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_sandbox_namespace'::text FROM render_sandbox_namespace WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
