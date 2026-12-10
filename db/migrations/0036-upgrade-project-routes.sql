SET LOCAL search_path TO pg_catalog, pg_temp, public;

DO $migration$
DECLARE
  t_id uuid;
  v_records integer;
  created_at text := to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  previous_tenant text := current_setting('qm.tenant_id', true);
BEGIN
  FOR t_id IN SELECT DISTINCT tenant_id FROM public.projects ORDER BY tenant_id
  LOOP
    PERFORM set_config('qm.tenant_id', t_id::text, true);

    CREATE TEMP TABLE _pr_candidate ON COMMIT DROP AS
    WITH project_scopes(scope) AS (
      SELECT 'group:web-project-' || id FROM public.projects WHERE tenant_id = t_id
    ), physical(scope, backend) AS (
      SELECT id, json->>'backend' FROM public.sandbox_routing WHERE tenant_id = t_id
      UNION ALL SELECT id, 'e2b' FROM public.e2b_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'modal' FROM public.modal_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'aws' FROM public.aws_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'superserve' FROM public.superserve_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'render' FROM public.render_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'sprites' FROM public.sprites_initialization WHERE tenant_id = t_id
      UNION ALL SELECT id, 'smolmachines' FROM public.smolmachines_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'do-managed-agents' FROM public.do_managed_agents_sandbox_bodies WHERE tenant_id = t_id
    ), unadopted AS (
      SELECT DISTINCT f.scope, f.backend,
        'legacy-' || left(encode(sha256(convert_to(f.backend || ':' || f.scope, 'UTF8')), 'hex'), 24) AS standard_id,
        'legacy-' || left(encode(sha256(convert_to(f.backend || ':' || f.scope || ':route', 'UTF8')), 'hex'), 24) AS id
      FROM physical f JOIN project_scopes p ON p.scope = f.scope
      WHERE nullif(btrim(f.backend), '') IS NOT NULL AND NOT EXISTS (
        SELECT FROM public.sandbox_resources r WHERE r.tenant_id = t_id
          AND r.json->>'backingScopeId' = f.scope AND r.json->>'backend' = f.backend
      )
    )
    SELECT u.scope, u.backend, u.id FROM unadopted u
    WHERE EXISTS (
      SELECT FROM public.sandbox_resources r WHERE r.tenant_id = t_id AND r.id = u.standard_id
        AND r.json->>'backingScopeId' = u.scope
    );

    INSERT INTO public.sandbox_resources(tenant_id, id, json)
    SELECT t_id, c.id, jsonb_build_object(
      'id', c.id, 'backend', c.backend, 'ownerScopeId', c.scope, 'backingScopeId', c.scope,
      'name', 'Existing scoped computer', 'createdBy', 'system', 'createdAt', created_at,
      'legacy', true, 'state', 'unverified')
    FROM _pr_candidate c ORDER BY c.id
    ON CONFLICT (tenant_id, id) DO NOTHING;
    GET DIAGNOSTICS v_records = ROW_COUNT;

    IF v_records > 0 THEN
      INSERT INTO public.durable_map_versions(tenant_id, tbl, v) VALUES (t_id, 'sandbox_resources', 1)
      ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;

      INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
      SELECT t_id, floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint, 'system',
        'sandbox.legacy_adopted', c.id, c.scope, c.backend
      FROM _pr_candidate c ORDER BY c.id;
    END IF;

    DROP TABLE _pr_candidate;
  END LOOP;
  PERFORM set_config('qm.tenant_id', coalesce(previous_tenant, ''), true);
END
$migration$;
