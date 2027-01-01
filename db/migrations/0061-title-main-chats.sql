UPDATE sessions s
   SET title = 'Main chat'
  FROM participants p
 WHERE p.tenant_id = s.tenant_id
   AND p.session_id = s.id
   AND s.type = 'dm'
   AND s.parent_session_id IS NULL
   AND s.thread_ref = 'web:' || p.principal_id || ':main:' || COALESCE(s.persona_id, 'personal')
   AND s.title IS DISTINCT FROM 'Main chat';
