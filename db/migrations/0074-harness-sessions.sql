CREATE TABLE public.harness_sessions (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id text NOT NULL,
    json jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

ALTER TABLE public.harness_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.harness_sessions USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX harness_sessions_ownerscopeid_fold ON public.harness_sessions USING hash (lower(json->>'ownerScopeId'));
CREATE INDEX harness_sessions_ownerscopeid_unicode ON public.harness_sessions USING btree (id) WHERE (json->>'ownerScopeId') ~ '[^\x01-\x7f]';

CREATE FUNCTION public.claim_harness_sessions_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'harness_sessions'::text FROM harness_sessions WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
