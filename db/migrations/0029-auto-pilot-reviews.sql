CREATE TABLE IF NOT EXISTS public.auto_pilot_reviews (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT auto_pilot_reviews_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT auto_pilot_reviews_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.auto_pilot_reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.auto_pilot_reviews;
CREATE POLICY tenant_isolation ON public.auto_pilot_reviews USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_auto_pilot_reviews() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM auto_pilot_reviews WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_auto_pilot_reviews_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'auto_pilot_reviews'::text FROM auto_pilot_reviews WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
