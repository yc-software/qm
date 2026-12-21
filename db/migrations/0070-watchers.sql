CREATE TABLE public.watchers (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id text NOT NULL,
    json jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

ALTER TABLE public.watchers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.watchers USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX watchers_route ON public.watchers (lower(json->>'route'), tenant_id);
CREATE INDEX watchers_owner ON public.watchers (tenant_id, lower(json->>'ownerScopeId'));
CREATE INDEX watchers_due ON public.watchers (((json->>'nextCheckAt')::bigint)) WHERE json->>'enabled' = 'true';

CREATE FUNCTION public.claim_watchers(route text, after_tenant uuid, after_id text, page_size integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM watchers WHERE json->>'enabled' = 'true'
        AND tenant_id IN (SELECT qm_serving_tenants())
        AND CASE WHEN route IS NULL THEN (json->>'nextCheckAt')::bigint <= extract(epoch FROM now()) * 1000
                 ELSE lower(json->>'route') = lower(route) AND json->>'route' = route END
        AND (after_tenant IS NULL OR (tenant_id, id) > (after_tenant, after_id))
        ORDER BY tenant_id, id LIMIT page_size $$;
