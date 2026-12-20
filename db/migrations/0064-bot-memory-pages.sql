CREATE TABLE public.memory_pages (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    type text NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
    body text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    updated_by text,
    deleted_at bigint,
    PRIMARY KEY (tenant_id, scope_id, slug)
);

CREATE TABLE public.memory_page_revisions (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    slug text NOT NULL,
    version integer NOT NULL,
    op text NOT NULL CHECK (op IN ('create', 'edit', 'delete')),
    source text NOT NULL CHECK (source IN ('tool', 'extract', 'dream', 'edit')),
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

CREATE INDEX memory_page_revisions_by_time ON public.memory_page_revisions (tenant_id, scope_id, at);

CREATE TABLE public.memory_edits (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL,
    id text NOT NULL,
    text text NOT NULL,
    author_id text NOT NULL,
    created_at bigint NOT NULL,
    removed_at bigint,
    removed_by text,
    PRIMARY KEY (tenant_id, id)
);

CREATE INDEX memory_edits_active ON public.memory_edits (tenant_id, scope_id, created_at) WHERE removed_at IS NULL;

CREATE TABLE public.bot_memory_jobs (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL CHECK (starts_with(scope_id, 'persona:')),
    extract_due_at bigint,
    extract_attempts integer DEFAULT 0 NOT NULL,
    dream_due_at bigint NOT NULL,
    dreamed_at bigint,
    dream_attempts integer DEFAULT 0 NOT NULL,
    lease_token text,
    lease_until bigint,
    last_extract jsonb,
    last_dream jsonb,
    PRIMARY KEY (tenant_id, scope_id)
);

CREATE TABLE public.bot_memory_cursors (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    scope_id text NOT NULL,
    session_id text NOT NULL,
    reviewed_seq bigint NOT NULL,
    noted_seq bigint NOT NULL,
    noted_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, session_id),
    FOREIGN KEY (tenant_id, scope_id) REFERENCES public.bot_memory_jobs (tenant_id, scope_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX bot_memory_cursors_by_session ON public.bot_memory_cursors (tenant_id, session_id);

ALTER TABLE public.memory_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_page_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_memory_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_memory_cursors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.memory_pages USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.memory_page_revisions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.memory_edits USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.bot_memory_jobs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
CREATE POLICY tenant_isolation ON public.bot_memory_cursors USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE FUNCTION public.claim_due_bot_memory_jobs(now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, scope_id FROM bot_memory_jobs
           WHERE (extract_due_at <= now OR dream_due_at <= now)
             AND (lease_until IS NULL OR lease_until <= now)
             AND tenant_id IN (SELECT qm_serving_tenants())
           ORDER BY tenant_id, scope_id $$;
