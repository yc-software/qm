CREATE TABLE IF NOT EXISTS public.bot_connections (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    id text NOT NULL,
    source_root_id text NOT NULL,
    target_root_id text NOT NULL,
    state text NOT NULL,
    reply_rule text NOT NULL,
    pins jsonb DEFAULT '[]'::jsonb NOT NULL,
    audience_hash text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    requested_by text NOT NULL,
    approved_by text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CONSTRAINT bot_connections_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT bot_connections_pair_key UNIQUE (tenant_id, source_root_id, target_root_id),
    CONSTRAINT bot_connections_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id),
    CONSTRAINT bot_connections_source_root_id_fkey FOREIGN KEY (tenant_id, source_root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT bot_connections_target_root_id_fkey FOREIGN KEY (tenant_id, target_root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT bot_connections_two_rooms CHECK ((source_root_id <> target_root_id)),
    CONSTRAINT bot_connections_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'requested'::text, 'active'::text, 'paused'::text, 'ended'::text]))),
    CONSTRAINT bot_connections_reply_rule_check CHECK ((reply_rule = ANY (ARRAY['ask'::text, 'auto'::text, 'direct'::text])))
);

CREATE INDEX IF NOT EXISTS bot_connections_by_target ON public.bot_connections USING btree (tenant_id, target_root_id);

ALTER TABLE public.bot_connections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.bot_connections;
CREATE POLICY tenant_isolation ON public.bot_connections USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE TABLE IF NOT EXISTS public.bot_exchanges (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    id text NOT NULL,
    connection_id text NOT NULL,
    asker text NOT NULL,
    question text NOT NULL,
    state text NOT NULL,
    hold_reason text,
    draft text,
    sources jsonb DEFAULT '[]'::jsonb NOT NULL,
    reply text,
    released_by text,
    created_at bigint NOT NULL,
    closed_at bigint,
    delivered_at bigint,
    failed_reason text,
    CONSTRAINT bot_exchanges_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT bot_exchanges_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id),
    CONSTRAINT bot_exchanges_connection_id_fkey FOREIGN KEY (tenant_id, connection_id) REFERENCES public.bot_connections(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT bot_exchanges_state_check CHECK ((state = ANY (ARRAY['proposed'::text, 'waiting'::text, 'held'::text, 'released'::text, 'declined'::text, 'cancelled'::text]))),
    CONSTRAINT bot_exchanges_hold_reason_check CHECK ((hold_reason = ANY (ARRAY['owner_review'::text, 'not_covered'::text, 'file_changed'::text, 'file_unread'::text])))
);

CREATE INDEX IF NOT EXISTS bot_exchanges_by_connection ON public.bot_exchanges USING btree (tenant_id, connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_exchanges_open ON public.bot_exchanges USING btree (tenant_id, connection_id) WHERE (state = ANY (ARRAY['proposed'::text, 'waiting'::text, 'held'::text]));
CREATE INDEX IF NOT EXISTS bot_exchanges_unsettled ON public.bot_exchanges USING btree (created_at) WHERE ((state = 'waiting'::text) OR ((state = 'released'::text) AND (delivered_at IS NULL) AND (failed_reason IS NULL)));

ALTER TABLE public.bot_exchanges ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.bot_exchanges;
CREATE POLICY tenant_isolation ON public.bot_exchanges USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE TABLE IF NOT EXISTS public.bot_connect_codes (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    code_hash text NOT NULL,
    target_root_id text NOT NULL,
    created_by text NOT NULL,
    expires_at bigint NOT NULL,
    CONSTRAINT bot_connect_codes_pkey PRIMARY KEY (tenant_id, code_hash),
    CONSTRAINT bot_connect_codes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id),
    CONSTRAINT bot_connect_codes_target_root_id_fkey FOREIGN KEY (tenant_id, target_root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS bot_connect_codes_by_target ON public.bot_connect_codes USING btree (tenant_id, target_root_id);

ALTER TABLE public.bot_connect_codes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.bot_connect_codes;
CREATE POLICY tenant_isolation ON public.bot_connect_codes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_bot_exchanges() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT asked.tenant_id, asked.id FROM bot_exchanges asked JOIN bot_connections via ON via.tenant_id = asked.tenant_id AND via.id = asked.connection_id WHERE ((asked.state = 'waiting' AND via.state = 'active') OR (asked.state = 'released' AND asked.delivered_at IS NULL AND asked.failed_reason IS NULL)) AND asked.tenant_id IN (SELECT qm_serving_tenants()) ORDER BY asked.created_at $$;
