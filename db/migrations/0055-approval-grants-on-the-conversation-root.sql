DELETE FROM approval_grants g
USING sessions s
WHERE s.tenant_id = g.tenant_id
  AND s.id = g.session_id
  AND s.parent_session_id IS NOT NULL;
