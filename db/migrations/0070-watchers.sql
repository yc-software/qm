CREATE TABLE public.watchers (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id text NOT NULL,
    json jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

ALTER TABLE public.watchers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.watchers USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX watchers_route ON public.watchers ((json->>'route'), tenant_id, id) WHERE json->>'enabled' = 'true';
CREATE INDEX watchers_owner ON public.watchers (tenant_id, lower(json->>'ownerScopeId'));
CREATE INDEX watchers_due ON public.watchers (((json->>'nextCheckAt')::bigint)) WHERE json->>'enabled' = 'true';

CREATE TABLE public.watch_receipts (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant(),
    watch_id text NOT NULL,
    id text NOT NULL,
    thread_id text,
    claimed boolean NOT NULL DEFAULT false,
    run_key text,
    PRIMARY KEY (tenant_id, watch_id, id),
    FOREIGN KEY (tenant_id, watch_id) REFERENCES public.watchers(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, run_key) REFERENCES public.runs(tenant_id, idempotency_key) ON DELETE CASCADE
);
ALTER TABLE public.watch_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.watch_receipts USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
CREATE INDEX watch_receipts_pending ON public.watch_receipts (tenant_id, watch_id, claimed DESC, id) WHERE run_key IS NULL;
CREATE INDEX watch_receipts_run ON public.watch_receipts (tenant_id, run_key) WHERE run_key IS NOT NULL;

CREATE FUNCTION public.claim_watchers(route text, after_tenant uuid, after_id text, page_size integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM (
        SELECT tenant_id,id FROM watchers
        WHERE json->>'enabled' = 'true' AND json->>'route' = route
        UNION ALL
        SELECT tenant_id,id FROM watchers WHERE route IS NULL AND json->>'enabled' = 'true'
            AND (json->>'nextCheckAt')::bigint <= (extract(epoch FROM now()) * 1000)::bigint
        UNION ALL
        SELECT DISTINCT m.tenant_id,m.watch_id FROM watch_receipts m
        JOIN watchers w ON w.tenant_id=m.tenant_id AND w.id=m.watch_id
        WHERE route IS NULL AND m.run_key IS NULL AND w.json->>'enabled'='true' AND w.json->>'nextCheckAt' IS NULL
    ) targets WHERE tenant_id IN (SELECT qm_serving_tenants())
        AND (after_tenant IS NULL OR (tenant_id, id) > (after_tenant, after_id))
        ORDER BY tenant_id, id LIMIT page_size $$;
