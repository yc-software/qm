CREATE TABLE public.watchers (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT watchers_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT watchers_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.watchers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.watchers USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX watchers_route ON public.watchers (lower(json->>'route'), tenant_id);
CREATE INDEX watchers_owner ON public.watchers (tenant_id, lower(json->>'ownerScopeId'));

CREATE FUNCTION public.claim_watchers(after_tenant uuid, after_id text, page_size integer, checked_before bigint, renew_before bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM watchers WHERE json->>'enabled' = 'true' AND json ? 'cursor'
        AND tenant_id IN (SELECT qm_serving_tenants())
        AND (COALESCE((json->>'lastCheckedAt')::bigint, 0) < checked_before
          OR (json->>'expiresAt')::bigint <= renew_before OR json ? 'lastError')
        AND (after_tenant IS NULL OR (tenant_id, id) > (after_tenant, after_id))
        ORDER BY tenant_id, id LIMIT page_size $$;

CREATE FUNCTION public.claim_watchers_tenants_by_route(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'watchers'::text FROM watchers
        WHERE lower(json->>'route') = lower(value) AND json->>'enabled' = 'true'
        AND tenant_id IN (SELECT qm_serving_tenants()) $$;
