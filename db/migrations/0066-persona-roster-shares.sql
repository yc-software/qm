CREATE TABLE public.persona_roster_shares (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    persona_id text NOT NULL,
    channel_id text NOT NULL,
    PRIMARY KEY (tenant_id, persona_id, channel_id),
    FOREIGN KEY (tenant_id, persona_id) REFERENCES public.personas (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.persona_roster_shares ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.persona_roster_shares USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
