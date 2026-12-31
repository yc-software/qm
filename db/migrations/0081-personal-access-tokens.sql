CREATE TABLE public.personal_access_tokens (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    principal_id text NOT NULL,
    name text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id)
);
CREATE INDEX personal_access_tokens_by_owner ON public.personal_access_tokens (tenant_id, principal_id);
ALTER TABLE public.personal_access_tokens ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.personal_access_tokens USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
