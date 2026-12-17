CREATE TABLE public.channel_history_fills (
  tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
  org_id text NOT NULL,
  surface text NOT NULL,
  account text NOT NULL,
  container text NOT NULL,
  thread text NOT NULL,
  boundary_ts text,
  complete boolean NOT NULL,
  filled_at bigint NOT NULL,
  PRIMARY KEY (tenant_id, org_id, surface, account, container, thread)
);

ALTER TABLE public.channel_history_fills ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.channel_history_fills
  USING (tenant_id = public.qm_bound_tenant())
  WITH CHECK (tenant_id = public.qm_bound_tenant());
