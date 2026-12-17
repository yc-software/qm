CREATE TABLE IF NOT EXISTS public.apns_devices (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT apns_devices_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT apns_devices_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.apns_devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.apns_devices;
CREATE POLICY tenant_isolation ON public.apns_devices USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE INDEX IF NOT EXISTS apns_devices_principalid_fold ON public.apns_devices USING hash (lower((json ->> 'principalId'::text)));
CREATE INDEX IF NOT EXISTS apns_devices_principalid_unicode ON public.apns_devices USING btree (id) WHERE ((json ->> 'principalId'::text) ~ '[^\x01-\x7f]'::text);
CREATE STATISTICS IF NOT EXISTS public.apns_devices_principalid_stats ON (json ->> 'principalId'::text) FROM public.apns_devices;

CREATE OR REPLACE FUNCTION public.claim_apns_devices() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM apns_devices WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_apns_devices_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'apns_devices'::text FROM apns_devices WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE OR REPLACE FUNCTION public.claim_apns_devices_tenants_by_principalid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'apns_devices'::text FROM apns_devices
                WHERE lower(json->>'principalId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;
