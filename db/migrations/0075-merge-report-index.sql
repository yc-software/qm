SET LOCAL lock_timeout = '5s';

CREATE TABLE public.merge_report_index (
    tenant_id uuid NOT NULL,
    session_id text NOT NULL,
    seq bigint NOT NULL,
    digest text NOT NULL,
    bytes integer NOT NULL CHECK (bytes > 0),
    links text[] NOT NULL,
    PRIMARY KEY (tenant_id, session_id, seq),
    FOREIGN KEY (tenant_id, session_id, seq) REFERENCES public.items(tenant_id, session_id, seq) ON DELETE CASCADE
);

ALTER TABLE public.merge_report_index ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.merge_report_index USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
