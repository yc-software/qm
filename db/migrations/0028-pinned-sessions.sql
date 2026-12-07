SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.pinned_sessions (
    scope_id text NOT NULL,
    session_id text NOT NULL,
    pinned_by text NOT NULL,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT pinned_sessions_pkey PRIMARY KEY (tenant_id, scope_id, session_id),
    CONSTRAINT pinned_sessions_scope_id_check CHECK (
        (split_part(scope_id, ':'::text, 1) = ANY (ARRAY['personal'::text, 'channel'::text, 'team'::text, 'org'::text, 'group'::text, 'persona'::text]))
        AND (position(':'::text IN scope_id) > 0)
        AND (substr(scope_id, position(':'::text IN scope_id) + 1) <> ''::text)
    ),
    CONSTRAINT pinned_sessions_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT pinned_sessions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

CREATE INDEX IF NOT EXISTS pinned_sessions_by_scope_pinned_at ON public.pinned_sessions USING btree (tenant_id, scope_id, pinned_at DESC, session_id DESC);
CREATE INDEX IF NOT EXISTS pinned_sessions_by_session ON public.pinned_sessions USING btree (tenant_id, session_id);

ALTER TABLE public.pinned_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.pinned_sessions;
CREATE POLICY tenant_isolation ON public.pinned_sessions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'participants'
           AND column_name = 'pinned'
    ) THEN
        INSERT INTO public.pinned_sessions (tenant_id, scope_id, session_id, pinned_by, pinned_at)
        SELECT
            p.tenant_id,
            'personal:' || COALESCE(
                l.user_id::text,
                CASE
                    WHEN length(f.folded) = 36 AND pg_input_is_valid(f.folded, 'uuid') THEN lower(f.folded)
                    ELSE encode(
                        set_byte(
                            set_byte(
                                substring(h.digest_bytes FROM 1 FOR 16),
                                6,
                                (get_byte(h.digest_bytes, 6) & 15) | 128
                            ),
                            8,
                            (get_byte(h.digest_bytes, 8) & 63) | 128
                        ),
                        'hex'
                    )::uuid::text
                END
            ),
            p.session_id,
            p.principal_id,
            now()
        FROM public.participants p
        JOIN public.sessions s
          ON s.tenant_id = p.tenant_id AND s.id = p.session_id
        CROSS JOIN LATERAL (
            SELECT CASE
                WHEN position('@' IN btrim(p.principal_id)) > 0 THEN lower(btrim(p.principal_id))
                ELSE btrim(p.principal_id)
            END AS folded
        ) f
        LEFT JOIN public.user_links l
          ON l.tenant_id = p.tenant_id AND l.alias_id = f.folded
        CROSS JOIN LATERAL (
            SELECT sha256(decode('8f0b6a523c1e5d7a9b4e2f6c1d8a7e30', 'hex') || convert_to(f.folded, 'UTF8')) AS digest_bytes
        ) h
        WHERE p.pinned = true
          AND NOT s.ephemeral
          AND s.parent_session_id IS NULL
          AND s.thread_ref NOT LIKE 'subagent:%'
          AND f.folded <> ''
        ON CONFLICT (tenant_id, scope_id, session_id) DO NOTHING;

        DROP INDEX IF EXISTS public.participants_pinned_or_archived_by_principal;
        ALTER TABLE public.participants DROP COLUMN IF EXISTS pinned;
    END IF;
END
$$;
