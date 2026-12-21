CREATE TABLE public.gmail_watches (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT gmail_watches_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT gmail_watches_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.gmail_watches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.gmail_watches USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX gmail_watches_email ON public.gmail_watches (lower(json->>'email'), tenant_id);
CREATE INDEX gmail_watches_owner ON public.gmail_watches (tenant_id, lower(json->>'owner'));

CREATE FUNCTION public.claim_gmail_watches() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM gmail_watches WHERE json->>'enabled' = 'true'
        AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_gmail_watches_tenants_by_email(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'gmail_watches'::text FROM gmail_watches
        WHERE lower(json->>'email') = lower(value) AND json->>'enabled' = 'true'
        AND tenant_id IN (SELECT qm_serving_tenants()) $$;
