SET LOCAL lock_timeout = '5s';

CREATE TABLE public.discord_gateway_health (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  version uuid NOT NULL,
  ready boolean NOT NULL,
  observed_at timestamptz NOT NULL,
  last_error text,
  failures integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  paused boolean NOT NULL DEFAULT false
);

ALTER TABLE public.discord_gateway_health ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.discord_gateway_health
  USING (tenant_id = public.qm_bound_tenant())
  WITH CHECK (tenant_id = public.qm_bound_tenant());
