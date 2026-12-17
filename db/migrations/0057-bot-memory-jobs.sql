CREATE TABLE public.bot_memory_jobs (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    scope_id text NOT NULL CHECK (starts_with(scope_id, 'persona:')),
    created_at bigint NOT NULL,
    extract_due_at bigint,
    pending_since bigint,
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
    eligible_seqs bigint[] NOT NULL,
    noted_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, session_id),
    FOREIGN KEY (tenant_id, scope_id) REFERENCES public.bot_memory_jobs (tenant_id, scope_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX bot_memory_cursors_by_session ON public.bot_memory_cursors (tenant_id, session_id);

ALTER TABLE public.bot_memory_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_memory_cursors ENABLE ROW LEVEL SECURITY;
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
