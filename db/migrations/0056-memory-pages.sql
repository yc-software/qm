CREATE TABLE public.memory_pages (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    type text NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
    body text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    legacy_fact_id bigint,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    updated_by text,
    forgotten_at bigint,
    PRIMARY KEY (tenant_id, scope_id, slug)
);

CREATE UNIQUE INDEX memory_pages_legacy_fact ON public.memory_pages (tenant_id, scope_id, legacy_fact_id) WHERE legacy_fact_id IS NOT NULL;

CREATE TABLE public.memory_page_revisions (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    slug text NOT NULL,
    version integer NOT NULL,
    op text NOT NULL CHECK (op IN ('create', 'edit', 'forget')),
    source text NOT NULL CHECK (source IN ('tool', 'extract', 'dream', 'web')),
    name text NOT NULL,
    description text NOT NULL,
    type text NOT NULL,
    body text NOT NULL,
    at bigint NOT NULL,
    by text,
    session_id text,
    PRIMARY KEY (tenant_id, scope_id, slug, version),
    FOREIGN KEY (tenant_id, scope_id, slug) REFERENCES public.memory_pages (tenant_id, scope_id, slug)
);

ALTER TABLE public.memory_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_page_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.memory_pages USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.memory_page_revisions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
