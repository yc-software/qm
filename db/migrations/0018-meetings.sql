SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS public.meetings (
    id uuid NOT NULL,
    session_id text NOT NULL,
    owner text NOT NULL,
    app text,
    timezone text NOT NULL,
    started_at bigint NOT NULL,
    last_seen_at bigint NOT NULL,
    ended_at bigint,
    calendar jsonb NOT NULL,
    start_run_id text,
    stop_run_id text,
    notes jsonb DEFAULT '{}'::jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT meetings_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT meetings_session_key UNIQUE (tenant_id, session_id),
    CONSTRAINT meetings_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT meetings_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.meetings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.meetings;
CREATE POLICY tenant_isolation ON public.meetings USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
