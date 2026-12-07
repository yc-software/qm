SET LOCAL lock_timeout = '5s';

ALTER TABLE persona_access
  DROP CONSTRAINT persona_access_role_check,
  ADD CONSTRAINT persona_access_role_check CHECK (role IN ('owner', 'write', 'read', 'ask')),
  ADD CONSTRAINT persona_access_ask_not_pinned CHECK (NOT (role = 'ask' AND pinned));
