SET LOCAL lock_timeout = '5s';

CREATE FUNCTION pg_temp.qm_person_scope(tenant uuid, principal text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT 'personal:' || COALESCE(
    (SELECT l.user_id::text FROM public.user_links l WHERE l.tenant_id = tenant AND l.alias_id = f.folded),
    CASE
      WHEN length(f.folded) = 36 AND pg_input_is_valid(f.folded, 'uuid') THEN lower(f.folded)
      ELSE encode(
        set_byte(
          set_byte(substring(h.digest_bytes FROM 1 FOR 16), 6, (get_byte(h.digest_bytes, 6) & 15) | 128),
          8,
          (get_byte(h.digest_bytes, 8) & 63) | 128
        ),
        'hex'
      )::uuid::text
    END
  )
  FROM (
    SELECT CASE
      WHEN position('@' IN btrim(principal)) > 0 THEN lower(btrim(principal))
      ELSE btrim(principal)
    END AS folded
  ) f
  CROSS JOIN LATERAL (
    SELECT sha256(decode('8f0b6a523c1e5d7a9b4e2f6c1d8a7e30', 'hex') || convert_to(f.folded, 'UTF8')) AS digest_bytes
  ) h
$$;

DO $$
DECLARE
  previous_tenant text := current_setting('qm.tenant_id', true);
  t uuid;
BEGIN
  FOR t IN SELECT DISTINCT m.tenant_id FROM public.meetings m WHERE m.shared_at IS NOT NULL LOOP
    PERFORM set_config('qm.tenant_id', t::text, true);
    CREATE TEMP TABLE meeting_attendees ON COMMIT DROP AS
      SELECT m.id, p.session_id, p.principal_id, m.owner,
             pg_temp.qm_person_scope(t, m.owner) AS owner_scope,
             pg_temp.qm_person_scope(t, p.principal_id) AS attendee_scope
        FROM public.meetings m
        JOIN public.sessions s ON s.tenant_id = m.tenant_id AND s.id = m.session_id
        JOIN public.participants p ON p.tenant_id = m.tenant_id AND p.session_id = m.session_id
       WHERE m.tenant_id = t AND m.shared_at IS NOT NULL AND s.type <> 'group'
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(m.calendar -> 'event' -> 'attendees', '[]'::jsonb)) a
            WHERE a ->> 'member' = p.principal_id
         );
    DELETE FROM meeting_attendees WHERE attendee_scope = owner_scope;
    INSERT INTO public.acl_grants (tenant_id, owner_scope_id, path, grantee_scope_id, permission, granted_by)
      SELECT t, owner_scope, 'meeting:' || id, attendee_scope, 'read', owner FROM meeting_attendees
      ON CONFLICT DO NOTHING;
    DELETE FROM public.participants p
     USING meeting_attendees a
     WHERE p.tenant_id = t AND p.session_id = a.session_id AND p.principal_id = a.principal_id;
    DROP TABLE meeting_attendees;
  END LOOP;
  PERFORM set_config('qm.tenant_id', coalesce(previous_tenant, ''), true);
END
$$;
