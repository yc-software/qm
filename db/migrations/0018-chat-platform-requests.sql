CREATE TABLE IF NOT EXISTS public.chat_platform_requests (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT chat_platform_requests_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT chat_platform_requests_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.chat_platform_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.chat_platform_requests;
CREATE POLICY tenant_isolation ON public.chat_platform_requests USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_chat_platform_requests() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM chat_platform_requests WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_chat_platform_requests_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'chat_platform_requests'::text FROM chat_platform_requests WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
