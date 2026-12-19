-- Adopt project computers that the one-shot sandbox-resource upgrade missed, so 0037 can move them.
--
-- 0037 refuses to run while a project scope still has a scope-keyed provider body (or routing row)
-- with no sandbox_resources record of the same backend. The upgrade that would adopt it
-- (upgradeLegacySandboxes) runs once per database behind the "explicit-defaults" marker and only
-- scans some provider tables, so on an already-upgraded database the precondition can never be met
-- by redeploying the previous release. This migration does the same adoption in SQL, ahead of 0037:
-- it records each such body as a legacy, unverified computer owned by the project scope, with the
-- same id the upgrade would have used, and sets it as the scope's default only when the scope has
-- no default yet. It never touches the provider bodies themselves.
--
-- After 0037 has run, public.projects is empty, so this is a no-op on databases that already applied it.

SET LOCAL search_path TO pg_catalog, pg_temp, public;

DO $migration$
DECLARE
  t_id uuid;
  v_records integer;
  v_defaults integer;
  created_at text := to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  previous_tenant text := current_setting('qm.tenant_id', true);
BEGIN
  FOR t_id IN SELECT DISTINCT tenant_id FROM public.projects ORDER BY tenant_id
  LOOP
    PERFORM set_config('qm.tenant_id', t_id::text, true);

    CREATE TEMP TABLE _pa_candidate ON COMMIT DROP AS
    WITH project_scopes(scope) AS (
      SELECT 'group:web-project-' || id FROM public.projects WHERE tenant_id = t_id
    ), physical(scope, backend, routed) AS (
      SELECT id, json->>'backend', true FROM public.sandbox_routing WHERE tenant_id = t_id
      UNION ALL SELECT id, 'e2b', false FROM public.e2b_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'modal', false FROM public.modal_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'aws', false FROM public.aws_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'superserve', false FROM public.superserve_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'render', false FROM public.render_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'sprites', false FROM public.sprites_initialization WHERE tenant_id = t_id
      UNION ALL SELECT id, 'smolmachines', false FROM public.smolmachines_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'do-managed-agents', false FROM public.do_managed_agents_sandbox_bodies WHERE tenant_id = t_id
    )
    SELECT f.scope, f.backend, bool_or(f.routed) AS routed,
      'legacy-' || left(encode(sha256(convert_to(f.backend || ':' || f.scope, 'UTF8')), 'hex'), 24) AS id
    FROM physical f JOIN project_scopes p ON p.scope = f.scope
    WHERE nullif(btrim(f.backend), '') IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.sandbox_resources r WHERE r.tenant_id = t_id
        AND r.json->>'backingScopeId' = f.scope AND r.json->>'backend' = f.backend
    )
    GROUP BY f.scope, f.backend;

    INSERT INTO public.sandbox_resources(tenant_id, id, json)
    SELECT t_id, c.id, jsonb_build_object(
      'id', c.id, 'backend', c.backend, 'ownerScopeId', c.scope, 'backingScopeId', c.scope,
      'name', 'Existing scoped computer', 'createdBy', 'system', 'createdAt', created_at,
      'legacy', true, 'state', 'unverified')
    FROM _pa_candidate c ORDER BY c.id
    ON CONFLICT (tenant_id, id) DO NOTHING;
    GET DIAGNOSTICS v_records = ROW_COUNT;

    -- A scope without a default gets one, as the upgrade would: its routed backend if it has one,
    -- otherwise its only adopted computer. A scope with several unrouted bodies keeps no default,
    -- so the migration does not guess which one the old configuration would have used.
    INSERT INTO public.sandbox_defaults(tenant_id, id, json)
    SELECT t_id, pick.scope, jsonb_build_object('sandboxId', pick.id)
    FROM (
      SELECT DISTINCT ON (c.scope) c.scope, c.id, c.routed, count(*) OVER (PARTITION BY c.scope) AS n
      FROM _pa_candidate c ORDER BY c.scope, c.routed DESC, c.id
    ) pick
    WHERE (pick.routed OR pick.n = 1) AND NOT EXISTS (
      SELECT FROM public.sandbox_defaults d WHERE d.tenant_id = t_id AND d.id = pick.scope
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;
    GET DIAGNOSTICS v_defaults = ROW_COUNT;

    INSERT INTO public.durable_map_versions(tenant_id, tbl, v)
    SELECT t_id, tbl, 1 FROM (VALUES ('sandbox_defaults', v_defaults), ('sandbox_resources', v_records)) changed(tbl, n)
    WHERE n > 0 ORDER BY tbl
    ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;

    IF v_records > 0 OR v_defaults > 0 THEN
      INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
      SELECT t_id, floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint, 'system',
        'sandbox.legacy_adopted', c.id, c.scope, c.backend
      FROM _pa_candidate c ORDER BY c.id;
    END IF;

    DROP TABLE _pa_candidate;
  END LOOP;
  PERFORM set_config('qm.tenant_id', coalesce(previous_tenant, ''), true);
END
$migration$;
