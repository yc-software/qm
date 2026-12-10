-- Drop project-scope sandbox routing rows that name no backend, so 0037 can move the project.
--
-- 0037 refuses to run while a project scope has a scope-keyed provider body or routing row with no
-- sandbox_resources record of the same backend. A routing row whose backend is missing or blank can
-- never satisfy that check: 0036-upgrade-project-computers skips it (there is no backend to adopt),
-- and no record can match a null backend. Such a row routes nowhere, so this migration deletes it
-- and records each deletion, with the row's JSON, in the audit log.
--
-- It then repeats 0037's precondition and, if any project computer is still unadopted, stops with
-- the scope, backend and source table of each one, so the failure names what to repair.
--
-- Sorts after 0036-upgrade-project-computers and before 0037. After 0037 has run, public.projects
-- is empty, so this is a no-op on databases that already applied it.

SET LOCAL search_path TO pg_catalog, pg_temp, public;

DO $migration$
DECLARE
  t_id uuid;
  v_deleted integer;
  v_left text;
  previous_tenant text := current_setting('qm.tenant_id', true);
BEGIN
  FOR t_id IN SELECT DISTINCT tenant_id FROM public.projects ORDER BY tenant_id
  LOOP
    PERFORM set_config('qm.tenant_id', t_id::text, true);

    WITH gone AS (
      DELETE FROM public.sandbox_routing r
      WHERE r.tenant_id = t_id
        AND r.id IN (SELECT 'group:web-project-' || p.id FROM public.projects p WHERE p.tenant_id = t_id)
        AND nullif(btrim(r.json->>'backend'), '') IS NULL
      RETURNING r.id, r.json
    ), logged AS (
      INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
      SELECT t_id, floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint, 'system',
        'sandbox.backendless_route_dropped', g.id, g.id, coalesce(g.json::text, 'null')
      FROM gone g
      RETURNING 1
    )
    SELECT count(*) INTO v_deleted FROM logged;

    IF v_deleted > 0 THEN
      INSERT INTO public.durable_map_versions(tenant_id, tbl, v) VALUES (t_id, 'sandbox_routing', 1)
      ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
    END IF;

    WITH project_scopes(scope) AS (
      SELECT 'group:web-project-' || id FROM public.projects WHERE tenant_id = t_id
    ), physical(scope, backend, source) AS (
      SELECT id, json->>'backend', 'sandbox_routing' FROM public.sandbox_routing WHERE tenant_id = t_id
      UNION ALL SELECT id, 'e2b', 'e2b_sandbox_bodies' FROM public.e2b_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'modal', 'modal_sandbox_bodies' FROM public.modal_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'aws', 'aws_sandbox_bodies' FROM public.aws_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'superserve', 'superserve_sandbox_bodies' FROM public.superserve_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'render', 'render_sandbox_bodies' FROM public.render_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'sprites', 'sprites_initialization' FROM public.sprites_initialization WHERE tenant_id = t_id
      UNION ALL SELECT id, 'smolmachines', 'smolmachines_sandbox_bodies' FROM public.smolmachines_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'do-managed-agents', 'do_managed_agents_sandbox_bodies' FROM public.do_managed_agents_sandbox_bodies WHERE tenant_id = t_id
    )
    SELECT string_agg(f.scope || ' ' || coalesce(f.backend, '(null)') || ' in ' || f.source, ', ' ORDER BY f.scope, f.source)
    INTO v_left
    FROM physical f JOIN project_scopes p ON p.scope = f.scope
    WHERE NOT EXISTS (
      SELECT FROM public.sandbox_resources r WHERE r.tenant_id = t_id
        AND r.json->>'backingScopeId' = f.scope AND r.json->>'backend' = f.backend
    );
    IF v_left IS NOT NULL THEN
      RAISE EXCEPTION 'Project computers still unadopted before 0037 for tenant %: %', t_id, v_left;
    END IF;
  END LOOP;
  PERFORM set_config('qm.tenant_id', coalesce(previous_tenant, ''), true);
END
$migration$;
