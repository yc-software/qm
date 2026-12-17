CREATE TABLE public.memory_page_sources (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    slug text NOT NULL,
    version integer NOT NULL,
    session_id text NOT NULL,
    seq bigint NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, slug, version, session_id, seq),
    FOREIGN KEY (tenant_id, scope_id, slug, version) REFERENCES public.memory_page_revisions (tenant_id, scope_id, slug, version)
);

CREATE TABLE public.memory_forgotten_sources (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    session_id text NOT NULL,
    seq bigint NOT NULL,
    forgotten_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, session_id, seq)
);

ALTER TABLE public.memory_page_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_forgotten_sources ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.memory_page_sources USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.memory_forgotten_sources USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
