CREATE FUNCTION qm_tenant_for_slack_app(key text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $lookup$
    SELECT (array_agg(DISTINCT tenant_id))[1] FROM slack_installation
    WHERE json->>'kind' IS DISTINCT FROM 'config-token' AND coalesce(json->>'personaId', 'base') = $1
    HAVING count(DISTINCT tenant_id) = 1
  $lookup$;
