CREATE INDEX IF NOT EXISTS session_mailbox_reportdue_fold ON public.session_mailbox USING hash (lower((json ->> 'reportDue'::text)));
CREATE INDEX IF NOT EXISTS session_mailbox_reportdue_unicode ON public.session_mailbox USING btree (id) WHERE ((json ->> 'reportDue'::text) ~ '[^\x01-\x7f]'::text);
CREATE STATISTICS IF NOT EXISTS public.session_mailbox_reportdue_stats ON (json ->> 'reportDue'::text) FROM public.session_mailbox;

CREATE OR REPLACE FUNCTION public.claim_session_mailbox_by_reportdue(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM session_mailbox WHERE lower(json->>'reportDue') = lower(value) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_session_mailbox_tenants_by_reportdue(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_mailbox'::text FROM session_mailbox
                WHERE lower(json->>'reportDue') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;
