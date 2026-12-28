CREATE TABLE public.mcp_tokens (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id text NOT NULL,
    json jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

ALTER TABLE public.mcp_tokens ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.mcp_tokens
    USING (tenant_id = public.qm_bound_tenant())
    WITH CHECK (tenant_id = public.qm_bound_tenant());
