SET LOCAL lock_timeout = '5s';

ALTER TABLE public.persona_access DROP CONSTRAINT persona_access_grantee_scope_id_check,
    ADD CONSTRAINT persona_access_grantee_scope_id_check CHECK (split_part(grantee_scope_id, ':', 1) IN ('personal', 'team', 'org', 'channel', 'group', 'persona'));
