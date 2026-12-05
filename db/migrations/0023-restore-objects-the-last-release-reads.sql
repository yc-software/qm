SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS public.ambient_cursors (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT ambient_cursors_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT ambient_cursors_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.ambient_cursors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.ambient_cursors;
CREATE POLICY tenant_isolation ON public.ambient_cursors USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_ambient_cursors() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM ambient_cursors WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_ambient_cursors_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'ambient_cursors'::text FROM ambient_cursors WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE UNIQUE INDEX IF NOT EXISTS tenants_partner_chat_account ON public.tenants ((settings->>'partnerChatAccount'));
