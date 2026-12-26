CREATE TABLE public.persona_roster_shares (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
    persona_id text NOT NULL,
    channel_id text NOT NULL,
    assignment_session_id text,
    UNIQUE NULLS NOT DISTINCT (tenant_id, persona_id, channel_id, assignment_session_id),
    FOREIGN KEY (tenant_id, assignment_session_id) REFERENCES public.sessions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, persona_id) REFERENCES public.personas (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX persona_roster_shares_by_assignment ON public.persona_roster_shares (tenant_id, assignment_session_id) WHERE assignment_session_id IS NOT NULL;

CREATE FUNCTION public.revoke_replaced_persona_share() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM public.persona_roster_shares WHERE tenant_id = OLD.tenant_id AND assignment_session_id = OLD.id;
    RETURN NEW;
END
$$;

CREATE TRIGGER revoke_replaced_persona_share AFTER UPDATE OF persona_id ON public.sessions
    FOR EACH ROW WHEN (OLD.persona_id IS NOT NULL AND OLD.persona_id IS DISTINCT FROM NEW.persona_id)
    EXECUTE FUNCTION public.revoke_replaced_persona_share();

ALTER TABLE public.persona_roster_shares ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.persona_roster_shares USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));
