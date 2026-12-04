SET LOCAL lock_timeout = '5s';
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS bot_root_id text;

ALTER TABLE public.sessions DROP CONSTRAINT IF EXISTS sessions_bot_root_shape;
ALTER TABLE public.sessions ADD CONSTRAINT sessions_bot_root_shape CHECK (((bot_root_id IS DISTINCT FROM id) OR ((persona_id IS NOT NULL) AND (parent_session_id IS NULL)))) NOT VALID;
ALTER TABLE public.sessions VALIDATE CONSTRAINT sessions_bot_root_shape;

ALTER TABLE public.sessions DROP CONSTRAINT IF EXISTS sessions_bot_root_id_fkey;
ALTER TABLE public.sessions ADD CONSTRAINT sessions_bot_root_id_fkey FOREIGN KEY (tenant_id, bot_root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE SET NULL (bot_root_id) NOT VALID;
ALTER TABLE public.sessions VALIDATE CONSTRAINT sessions_bot_root_id_fkey;

CREATE TABLE IF NOT EXISTS public.drive_cursors (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    root_id text NOT NULL,
    seq bigint DEFAULT 0 NOT NULL,
    CONSTRAINT drive_cursors_pkey PRIMARY KEY (tenant_id, root_id),
    CONSTRAINT drive_cursors_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id),
    CONSTRAINT drive_cursors_root_id_fkey FOREIGN KEY (tenant_id, root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.drive_cursors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.drive_cursors;
CREATE POLICY tenant_isolation ON public.drive_cursors USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE TABLE IF NOT EXISTS public.drive_revisions (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    root_id text NOT NULL,
    seq bigint NOT NULL,
    path text NOT NULL,
    etag text NOT NULL,
    blob_key text,
    sha256 text,
    size bigint NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    actor text NOT NULL,
    created_at bigint NOT NULL,
    op_id text NOT NULL,
    fingerprint text NOT NULL,
    CONSTRAINT drive_revisions_pkey PRIMARY KEY (tenant_id, root_id, seq),
    CONSTRAINT drive_revisions_op_id_key UNIQUE (tenant_id, root_id, op_id),
    CONSTRAINT drive_revisions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id),
    CONSTRAINT drive_revisions_cursor_fkey FOREIGN KEY (tenant_id, root_id) REFERENCES public.drive_cursors(tenant_id, root_id) ON DELETE CASCADE,
    CONSTRAINT drive_revisions_tombstone CHECK (((deleted = (blob_key IS NULL)) AND (deleted = (sha256 IS NULL)) AND ((NOT deleted) OR (size = 0))))
);

CREATE INDEX IF NOT EXISTS drive_revisions_by_path ON public.drive_revisions USING btree (tenant_id, root_id, path, seq DESC);

ALTER TABLE public.drive_revisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.drive_revisions;
CREATE POLICY tenant_isolation ON public.drive_revisions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
