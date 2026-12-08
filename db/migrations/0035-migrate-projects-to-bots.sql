SET LOCAL lock_timeout = '10s';

LOCK TABLE public.projects IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE public.project_bot_map (
  tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant() REFERENCES public.tenants(id),
  project_id text NOT NULL,
  bot_id text,
  action text NOT NULL CHECK (action IN ('create', 'skip')),
  migrated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((action = 'skip') = (bot_id IS NULL)),
  PRIMARY KEY (tenant_id, project_id)
);

ALTER TABLE public.project_bot_map ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.project_bot_map
  USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());

SET LOCAL search_path TO pg_catalog, pg_temp, public;

DO $migration$
DECLARE
  t_id uuid;
  target_project record;
  entry record;
  fresh uuid;
  hashed bytea;
  now_ms bigint := floor(extract(epoch FROM statement_timestamp()) * 1000);
  v_mutated text[];
  v_expired_approval_ids text[] := ARRAY[]::text[];
  v_rows integer;
  v_clones integer;
  v_del integer;
  v_changed boolean;
  v_tbl text;
  v_conflict text;
  capped_projects text;
  unadopted_computers text;
  live_swarms text;
  remote_bindings text;
  orphan_projects text;
  blocked_automations text;
  blocked_homes text;
  handover_admin boolean;
  previous_tenant text := current_setting('qm.tenant_id', true);
BEGIN
  IF NOT EXISTS (SELECT FROM public.projects) THEN
    RETURN;
  END IF;

  CREATE TEMP TABLE _pm_seed (
    tenant_id uuid NOT NULL, id text NOT NULL, old_scope text NOT NULL, project jsonb NOT NULL,
    has_assets boolean NOT NULL DEFAULT false, capped boolean NOT NULL DEFAULT false,
    unadopted boolean NOT NULL DEFAULT false, has_live_swarm boolean NOT NULL DEFAULT false,
    remote_recall boolean NOT NULL DEFAULT false, stale_org boolean NOT NULL DEFAULT false, PRIMARY KEY (tenant_id, id)
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_inactive (tenant_id uuid NOT NULL, alias text NOT NULL, invited_guest boolean NOT NULL, PRIMARY KEY (tenant_id, alias)) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_project (
    id text PRIMARY KEY, old_scope text UNIQUE NOT NULL, project jsonb NOT NULL, channel text,
    owner_id uuid, owner_alias text, owner_active boolean, has_assets boolean NOT NULL DEFAULT false,
    pinned_bot text, bot text, action text NOT NULL DEFAULT 'create',
    channel_has_roster boolean NOT NULL DEFAULT false, channel_is_private boolean
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_chat (
    session_id text PRIMARY KEY, thread_ref text NOT NULL, root_ref text NOT NULL,
    project_id text NOT NULL, is_web boolean NOT NULL
  ) ON COMMIT DROP;
  CREATE INDEX _pm_chat_proj_thread ON _pm_chat (project_id, thread_ref);
  CREATE TEMP TABLE _pm_live_thread (project_id text NOT NULL, thread_ref text NOT NULL, scope text NOT NULL) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_alias (raw text PRIMARY KEY, folded text NOT NULL) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_identity (
    alias_id text PRIMARY KEY, alias text NOT NULL, user_id uuid NOT NULL, active boolean NOT NULL
  ) ON COMMIT DROP;
  CREATE INDEX _pm_identity_alias ON _pm_identity (alias);
  CREATE TEMP TABLE _pm_dm_pairs (org_id text NOT NULL, p_key text, s_key text) ON COMMIT DROP;
  CREATE INDEX _pm_dm_pairs_org_s ON _pm_dm_pairs (org_id, s_key) WHERE s_key IS NOT NULL;
  CREATE INDEX _pm_dm_pairs_org_p ON _pm_dm_pairs (org_id, p_key) WHERE p_key IS NOT NULL;
  CREATE TEMP TABLE _pm_channel_member (project_id text NOT NULL, key_val text NOT NULL, user_id uuid) ON COMMIT DROP;
  CREATE INDEX _pm_channel_member_key ON _pm_channel_member (project_id, key_val);
  CREATE INDEX _pm_channel_member_uid ON _pm_channel_member (project_id, user_id) WHERE user_id IS NOT NULL;
  CREATE TEMP TABLE _pm_member (
    project_id text NOT NULL, alias text NOT NULL, user_id uuid NOT NULL, position bigint NOT NULL,
    PRIMARY KEY (project_id, alias)
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_audience (
    project_id text NOT NULL, grantee text NOT NULL, PRIMARY KEY (project_id, grantee)
  ) ON COMMIT DROP;

  CREATE TEMP TABLE _pm_web_roster (
    project_id text NOT NULL,
    root_ref text NOT NULL,
    alias text NOT NULL,
    PRIMARY KEY (project_id, root_ref, alias)
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_trig_plan (
    tbl text NOT NULL,
    id text NOT NULL,
    orig_json jsonb NOT NULL,
    next_json jsonb NOT NULL,
    own_pid text,
    own_old text,
    raw_owner text,
    raw_created_by text,
    is_sys boolean NOT NULL,
    is_loop_bound boolean NOT NULL,
    is_active boolean NOT NULL,
    new_scope text,
    new_owner text,
    bound_target_pid text,
    bound_target_org text,
    fallback_ref text,
    converted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tbl, id)
  ) ON COMMIT DROP;
  CREATE FUNCTION pg_temp._pm_fold(raw text) RETURNS text LANGUAGE sql IMMUTABLE AS $fold$
    SELECT CASE
      WHEN nullif(btrim(raw), '') IS NULL THEN NULL
      WHEN strpos(raw, '@') > 0 OR pg_input_is_valid(btrim(raw), 'uuid') THEN lower(btrim(raw))
      ELSE btrim(raw)
    END
  $fold$;
  CREATE FUNCTION pg_temp._pm_live_monitor(m jsonb, at_ms bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $monitor$
    SELECT m @> '{"enabled":true}' AND CASE WHEN jsonb_typeof(m->'expiresAt') = 'number' THEN (m->>'expiresAt')::numeric > at_ms ELSE false END
  $monitor$;
  CREATE FUNCTION pg_temp._pm_actor_keys(p_actor text, p_org text) RETURNS text[] LANGUAGE sql STABLE AS $ak$
    WITH seed(k) AS (
      SELECT pg_temp._pm_fold(p_actor)
      UNION
      SELECT i.alias FROM _pm_identity i WHERE i.alias_id = pg_temp._pm_fold(p_actor)
      UNION
      SELECT i.user_id::text FROM _pm_identity i WHERE i.alias_id = pg_temp._pm_fold(p_actor)
    )
    SELECT array_remove(ARRAY(
      SELECT k FROM seed WHERE k IS NOT NULL
      UNION
      SELECT dm.p_key FROM seed s JOIN _pm_dm_pairs dm
        ON (p_org IS NULL OR dm.org_id = p_org) AND dm.s_key = s.k AND dm.p_key IS NOT NULL
      UNION
      SELECT dm.s_key FROM seed s JOIN _pm_dm_pairs dm
        ON (p_org IS NULL OR dm.org_id = p_org) AND dm.p_key = s.k AND dm.s_key IS NOT NULL
    ), NULL)
  $ak$;
  CREATE FUNCTION pg_temp._pm_in_project(p_pid text, p_keys text[]) RETURNS boolean LANGUAGE sql STABLE AS $ip$
    SELECT p_pid IS NOT NULL AND EXISTS (
      SELECT FROM _pm_identity i
      JOIN _pm_member m ON m.project_id = p_pid AND m.user_id = i.user_id
      WHERE (i.alias_id = ANY(p_keys) OR i.alias = ANY(p_keys)) AND i.active
    )
  $ip$;
  CREATE FUNCTION pg_temp._pm_in_channel(p_pid text, p_keys text[]) RETURNS boolean LANGUAGE sql STABLE AS $ic$
    SELECT p_pid IS NOT NULL AND EXISTS (
      SELECT FROM _pm_channel_member cmk
      WHERE cmk.project_id = p_pid
        AND (
          cmk.key_val = ANY(p_keys)
          OR (
            cmk.user_id IS NOT NULL AND EXISTS (
              SELECT FROM _pm_identity i
              WHERE (i.alias_id = ANY(p_keys) OR i.alias = ANY(p_keys))
                AND i.active AND i.user_id = cmk.user_id
            )
          )
        )
    )
  $ic$;
  CREATE FUNCTION pg_temp._pm_strings(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $strings$
    SELECT CASE WHEN jsonb_typeof(value) = 'array' THEN NOT EXISTS (
      SELECT FROM jsonb_array_elements(value) item WHERE jsonb_typeof(item) <> 'string' OR nullif(btrim(item #>> '{}'), '') IS NULL
    ) ELSE false END
  $strings$;
  CREATE FUNCTION pg_temp._pm_live_invite(member jsonb, at_ms bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $invite$
    SELECT CASE jsonb_typeof(member->'expiresAt') WHEN 'number' THEN (member->>'expiresAt')::numeric > at_ms
      WHEN 'null' THEN member->>'kind' IS NOT DISTINCT FROM 'teammate' ELSE false END
  $invite$;
  CREATE FUNCTION pg_temp._pm_home(p_tenant uuid, d jsonb, old_scope text, p_channel text, web_home text)
  RETURNS text LANGUAGE sql STABLE AS $home$
    SELECT coalesce(web_home, CASE
      WHEN d->>'type' = 'slack' AND head IS NOT NULL AND left(head, 1) NOT IN ('D','U','W') AND (
        d->>'audienceScopeId' = 'channel:' || head OR ((d->>'audienceScopeId' IS NULL OR d->>'audienceScopeId' = old_scope)
          AND (head = p_channel OR EXISTS (SELECT FROM public.directory_channels WHERE tenant_id = p_tenant AND channel_id = head)))
      ) THEN 'channel:' || head
      WHEN d->>'type' = 'group' AND head IS NOT NULL AND NOT starts_with(head, 'web-project-')
        AND d->>'audienceScopeId' = 'group:' || head AND d->>'audienceScopeId' IS DISTINCT FROM old_scope THEN 'group:' || head END)
    FROM (SELECT nullif(split_part(btrim(d->>'target'), ':', 1), '') AS head) target
  $home$;
  CREATE FUNCTION pg_temp._pm_dest(p_tenant uuid, d jsonb, old_scope text, bot text, p_channel text, web_home text)
  RETURNS jsonb LANGUAGE sql STABLE AS $dest$
    SELECT CASE WHEN d->>'audienceScopeId' IS DISTINCT FROM old_scope THEN d - 'project'
      ELSE (d - ARRAY['project','audienceScopeId']) || jsonb_strip_nulls(jsonb_build_object('audienceScopeId',
        coalesce(pg_temp._pm_home(p_tenant, d, old_scope, p_channel, web_home), 'persona:' || bot))) END
  $dest$;
  FOR t_id IN SELECT DISTINCT tenant_id FROM public.projects ORDER BY tenant_id
  LOOP
    PERFORM set_config('qm.tenant_id', t_id::text, true);
    FOR target_project IN SELECT id FROM public.projects WHERE tenant_id = t_id ORDER BY id LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('project:' || target_project.id, 0));
      INSERT INTO _pm_seed(tenant_id, id, old_scope, project)
      SELECT t_id, id, 'group:web-project-' || id, json
      FROM public.projects WHERE tenant_id = t_id AND id = target_project.id FOR UPDATE;
    END LOOP;
    WITH fields(tbl, row_id, field, valid) AS (
      SELECT 'projects', id, 'memberIds', pg_temp._pm_strings(project->'memberIds')
      FROM _pm_seed WHERE tenant_id = t_id
      UNION ALL SELECT 'projects', id, 'channelMemberIds', pg_temp._pm_strings(project->'channelMemberIds')
      FROM _pm_seed WHERE tenant_id = t_id AND project ? 'channelMemberIds'
      UNION ALL SELECT 'projects', id, 'slackChannel.channelId', jsonb_typeof(project #> '{slackChannel,channelId}') = 'string'
        AND nullif(btrim(project #>> '{slackChannel,channelId}'), '') IS NOT NULL
      FROM _pm_seed WHERE tenant_id = t_id AND project ? 'slackChannel'
      UNION ALL SELECT 'deployments', id, 'defaultAudience', pg_temp._pm_strings(json #> '{defaultAudience,granteeScopeIds}')
        AND jsonb_typeof(json #> '{defaultAudience,sourceScopeId}') = 'string' AND nullif(btrim(json #>> '{defaultAudience,sourceScopeId}'), '') IS NOT NULL
      FROM public.deployments WHERE tenant_id = t_id AND json ? 'defaultAudience'
      UNION ALL SELECT 'memory_registry', id, 'bindings', CASE WHEN jsonb_typeof(json->'bindings') = 'array' THEN NOT EXISTS (
        SELECT FROM jsonb_array_elements(json->'bindings') b WHERE jsonb_typeof(b->'scope') IS DISTINCT FROM 'string'
          OR nullif(btrim(b->>'scope'),'') IS NULL OR jsonb_typeof(b->'brain') IS DISTINCT FROM 'string' OR nullif(btrim(b->>'brain'),'') IS NULL
      ) ELSE false END FROM public.memory_registry WHERE tenant_id = t_id AND id = 'org'
      UNION ALL SELECT 'feature_flags', id, 'enabledScopes', pg_temp._pm_strings(json->'enabledScopes')
      FROM public.feature_flags WHERE tenant_id = t_id
      UNION ALL SELECT 'skills', s.id, 'approvals', pg_temp._pm_strings(s.json->'approvals')
      FROM public.skills s JOIN _pm_seed p ON p.tenant_id = s.tenant_id AND p.old_scope = s.json->>'scopeId' WHERE s.tenant_id = t_id
      UNION ALL SELECT 'swarms', s.id, 'members', jsonb_typeof(s.json->'pending') = 'boolean' AND CASE WHEN jsonb_typeof(s.json->'members') = 'array' THEN NOT EXISTS (
        SELECT FROM jsonb_array_elements(s.json->'members') m WHERE jsonb_typeof(m->'id') IS DISTINCT FROM 'string'
          OR m->>'state' IS NULL OR m->>'state' NOT IN ('reserved','ready','failed')
          OR (m->>'id' <> s.id AND jsonb_typeof(m->'parentId') IS DISTINCT FROM 'string')
          OR (m ? 'cleanupPending' AND jsonb_typeof(m->'cleanupPending') IS DISTINCT FROM 'boolean')
          OR (m ? 'control' AND (m->>'control' IS NULL OR m->>'control' NOT IN ('paused','stopped')))
      ) ELSE false END FROM public.swarms s JOIN _pm_seed p ON p.tenant_id = s.tenant_id AND p.old_scope = s.json->>'scopeId' WHERE s.tenant_id = t_id
      UNION ALL SELECT 'swarms', s.id, 'messages.notifications', CASE WHEN jsonb_typeof(s.json->'messages') = 'array' THEN NOT EXISTS (
        SELECT FROM jsonb_array_elements(s.json->'messages') m WHERE CASE WHEN jsonb_typeof(m->'notifications') = 'object' THEN EXISTS (
          SELECT FROM jsonb_each(m->'notifications') n WHERE n.value->>'state' IS NULL OR n.value->>'state' NOT IN ('pending','mailbox','queued','handed','failed')
            OR (n.value->>'state' = 'queued' AND jsonb_typeof(n.value->'runId') IS DISTINCT FROM 'string')
        ) ELSE true END
      ) ELSE false END FROM public.swarms s JOIN _pm_seed p ON p.tenant_id = s.tenant_id AND p.old_scope = s.json->>'scopeId' WHERE s.tenant_id = t_id
    )
    SELECT tbl,row_id,field INTO entry FROM fields WHERE valid IS NOT TRUE ORDER BY tbl,row_id,field LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Repair invalid %.% for tenant % row % before migrating projects', entry.tbl, entry.field, t_id, entry.row_id;
    END IF;
    WITH raw(alias, flag) AS (
      SELECT json->>'principalId', CASE WHEN json->>'source' = 'directory-sync' THEN 'sync' ELSE 'inactive' END
      FROM public.deactivated_principals WHERE tenant_id = t_id
      UNION ALL SELECT json->>'email', CASE WHEN pg_temp._pm_live_invite(json, now_ms)
        THEN 'live_invite' ELSE 'inactive' END FROM public.external_members WHERE tenant_id = t_id
      UNION ALL SELECT principal_id, 'surface_guest' FROM public.directory_members WHERE tenant_id = t_id AND (type <> 'internal' OR is_bot)
      UNION ALL SELECT slack_id, 'surface_guest' FROM public.directory_members WHERE tenant_id = t_id AND (type <> 'internal' OR is_bot)
      UNION ALL SELECT id::text, 'inactive' FROM public.users WHERE tenant_id = t_id AND (kind <> 'person' OR offboarded_at IS NOT NULL)
    ), folded AS (
      SELECT pg_temp._pm_fold(alias) AS alias, flag FROM raw WHERE pg_temp._pm_fold(alias) IS NOT NULL
    ), inactive AS (
      SELECT coalesce(l.user_id::text, f.alias) AS subject,
        bool_or(f.flag = 'live_invite') AND bool_or(f.flag = 'surface_guest') AND NOT bool_or(f.flag = 'inactive') AS invited_guest
      FROM folded f
      LEFT JOIN public.user_links l ON l.tenant_id = t_id AND l.alias_id = f.alias GROUP BY 1
      HAVING bool_or(f.flag IN ('inactive','surface_guest')) OR (bool_or(f.flag = 'sync') AND NOT bool_or(f.flag = 'live_invite'))
    )
    INSERT INTO _pm_inactive SELECT t_id, subject, invited_guest FROM inactive
    UNION SELECT t_id, l.alias_id, i.invited_guest FROM inactive i JOIN public.user_links l ON l.tenant_id = t_id AND l.user_id::text = i.subject;
    WITH scopes(scope) AS (
      SELECT scope_id FROM public.sessions WHERE tenant_id = t_id
      UNION ALL SELECT scope_id FROM public.memory_facts WHERE tenant_id = t_id AND deleted_at IS NULL
      UNION ALL SELECT id FROM public.environments WHERE tenant_id = t_id
      UNION ALL SELECT substr(owner_actor_id, 8) FROM public.environments WHERE tenant_id = t_id AND starts_with(owner_actor_id, 'system:')
      UNION ALL SELECT scope_id FROM public.environment_attachments WHERE tenant_id = t_id
      UNION ALL SELECT owner_scope_id FROM public.file_artifacts WHERE tenant_id = t_id
      UNION ALL SELECT json->>'scopeId' FROM public.skills WHERE tenant_id = t_id AND json->>'status' IS DISTINCT FROM 'archived'
      UNION ALL SELECT json->>'ownerScopeId' FROM public.crons WHERE tenant_id = t_id
      UNION ALL SELECT json->>'ownerScopeId' FROM public.webhooks WHERE tenant_id = t_id
      UNION ALL SELECT json->>'ownerScopeId' FROM public.loops WHERE tenant_id = t_id
      UNION ALL SELECT json->>'ownerScopeId' FROM public.monitors WHERE tenant_id = t_id
      UNION ALL SELECT json->>'ownerScopeId' FROM public.deployments WHERE tenant_id = t_id
      UNION ALL SELECT jsonb_array_elements_text(json #> '{defaultAudience,granteeScopeIds}') FROM public.deployments WHERE tenant_id = t_id
      UNION ALL SELECT json->>'scopeId' FROM public.connector_clients WHERE tenant_id = t_id
      UNION ALL SELECT json->>'ownerScopeId' FROM public.sandbox_resources WHERE tenant_id = t_id
        AND (json->>'state' IS DISTINCT FROM 'retired' OR coalesce((json->>'cleanupPending')::boolean, false) OR json->>'error' IS NOT NULL)
      UNION ALL SELECT split_part(id, '|', 1) FROM public.connector_clients WHERE tenant_id = t_id AND strpos(id, '|') > 0
      UNION ALL SELECT data->>'scopeId' FROM public.file_uploads WHERE tenant_id = t_id AND state IN ('pending', 'completing')
      UNION ALL SELECT json->>'targetScopeId' FROM public.skill_packs WHERE tenant_id = t_id
      UNION ALL SELECT json->>'audienceScopeId' FROM public.keychain_grants WHERE tenant_id = t_id AND json->>'status' = 'active'
      UNION ALL SELECT json->>'requesterScopeId' FROM public.keychain_asks WHERE tenant_id = t_id
      UNION ALL SELECT json->>'audienceScopeId' FROM public.secret_drops WHERE tenant_id = t_id
      UNION ALL SELECT id FROM public.sandbox_defaults WHERE tenant_id = t_id
      UNION ALL SELECT id FROM public.memory_tidy_profiles WHERE tenant_id = t_id
      UNION ALL SELECT id FROM public.soul_configs WHERE tenant_id = t_id AND nullif(btrim(json->>'content'), '') IS NOT NULL
      UNION ALL SELECT x.old_scope FROM _pm_seed x JOIN public.channel_policy cp
        ON cp.tenant_id = x.tenant_id AND cp.org_id = x.project->>'orgId' AND cp.container = 'web-project-' || x.id
        WHERE x.tenant_id = t_id AND nullif(btrim(cp.orders), '') IS NOT NULL
      UNION ALL SELECT b->>'scope' FROM public.memory_registry, jsonb_array_elements(json->'bindings') b WHERE tenant_id = t_id AND id = 'org'
      UNION ALL SELECT owner_scope_id FROM public.acl_grants WHERE tenant_id = t_id
      UNION ALL SELECT grantee_scope_id FROM public.acl_grants WHERE tenant_id = t_id
      UNION ALL SELECT scope_id FROM public.admin_grants WHERE tenant_id = t_id
      UNION ALL SELECT scope_id FROM public.team_rooms WHERE tenant_id = t_id
      UNION ALL SELECT scope_id FROM public.pinned_sessions WHERE tenant_id = t_id
    )
    UPDATE _pm_seed x SET has_assets = true WHERE x.tenant_id = t_id AND x.old_scope IN (SELECT scope FROM scopes);
    UPDATE _pm_seed x SET stale_org = true FROM (
      SELECT min(org_id) AS org_id FROM public.directory_members WHERE tenant_id = t_id HAVING count(DISTINCT org_id) = 1
    ) directory WHERE x.tenant_id = t_id AND x.project->>'orgId' <> directory.org_id;
    UPDATE _pm_seed x SET capped = true FROM public.spend_limit_configs c
    WHERE x.tenant_id = t_id AND c.tenant_id = t_id AND c.id = x.old_scope
      AND (jsonb_typeof(c.json #> '{limit,dailyUsd}') = 'number' OR jsonb_typeof(c.json #> '{limit,monthlyUsd}') = 'number')
      AND (x.has_assets OR (NOT x.stale_org AND nullif(btrim(x.project->>'ownerId'), '') IS NOT NULL
        AND NOT starts_with(btrim(x.project->>'ownerId'), 'system:') AND NOT EXISTS (
          SELECT FROM _pm_inactive i WHERE i.tenant_id = t_id AND i.alias = pg_temp._pm_fold(x.project->>'ownerId'))));
    UPDATE _pm_seed x SET remote_recall = true WHERE x.tenant_id = t_id AND EXISTS (
      SELECT FROM public.memory_registry mr, jsonb_array_elements(mr.json->'bindings') b
      WHERE mr.tenant_id = t_id AND mr.id = 'org' AND b->>'scope' = x.old_scope AND
        (b->'recall' IS DISTINCT FROM 'false'::jsonb OR b->>'capture' IS DISTINCT FROM 'off')
    );
    WITH physical(scope, backend) AS (
      SELECT id, json->>'backend' FROM public.sandbox_routing WHERE tenant_id = t_id
      UNION ALL SELECT id, 'e2b' FROM public.e2b_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'modal' FROM public.modal_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'aws' FROM public.aws_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'superserve' FROM public.superserve_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'render' FROM public.render_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'sprites' FROM public.sprites_initialization WHERE tenant_id = t_id
      UNION ALL SELECT id, 'smolmachines' FROM public.smolmachines_sandbox_bodies WHERE tenant_id = t_id
      UNION ALL SELECT id, 'do-managed-agents' FROM public.do_managed_agents_sandbox_bodies WHERE tenant_id = t_id
    )
    UPDATE _pm_seed x SET unadopted = true WHERE x.tenant_id = t_id AND EXISTS (
      SELECT FROM physical f WHERE f.scope = x.old_scope AND NOT EXISTS (
        SELECT FROM public.sandbox_resources r WHERE r.tenant_id = t_id AND r.json->>'backingScopeId' = f.scope
          AND r.json->>'backend' = f.backend
      )
    );
    UPDATE _pm_seed x SET has_live_swarm = true WHERE x.tenant_id = t_id AND EXISTS (
      SELECT FROM public.swarms s WHERE s.tenant_id = t_id AND s.json->>'scopeId' = x.old_scope
        AND (s.json @> '{"pending":true}' OR EXISTS (
          SELECT FROM jsonb_array_elements(s.json->'members') m WHERE m @> '{"cleanupPending":true}'
            OR (m->>'parentId' = s.id AND m->>'state' IS DISTINCT FROM 'failed' AND m->>'control' IS DISTINCT FROM 'stopped')
        ) OR EXISTS (
          SELECT FROM jsonb_array_elements(s.json->'messages') message, jsonb_each(message->'notifications') notification
          WHERE notification.value->>'state' = 'queued' AND EXISTS (
            SELECT FROM public.runs r WHERE r.tenant_id = t_id AND r.id = notification.value->>'runId' AND r.status IN ('pending','running')
          )
        ))
    );
  END LOOP;
  SELECT string_agg(tenant_id::text || '/' || id, ', ' ORDER BY tenant_id, id) INTO capped_projects FROM _pm_seed WHERE capped;
  IF capped_projects IS NOT NULL THEN
    RAISE EXCEPTION 'Clear or move project spend caps before retrying the migration (tenant/project): %', capped_projects;
  END IF;
  SELECT string_agg(tenant_id::text || '/' || id, ', ' ORDER BY tenant_id, id) INTO unadopted_computers FROM _pm_seed WHERE unadopted;
  IF unadopted_computers IS NOT NULL THEN
    RAISE EXCEPTION 'Run the existing computer upgrade on the previous release before migrating projects (tenant/project): %', unadopted_computers;
  END IF;
  SELECT string_agg(tenant_id::text || '/' || id, ', ' ORDER BY tenant_id, id) INTO live_swarms FROM _pm_seed WHERE has_live_swarm;
  IF live_swarms IS NOT NULL THEN
    RAISE EXCEPTION 'Finish or explicitly stop project swarm workers on the previous release before retrying (tenant/project): %', live_swarms;
  END IF;
  SELECT string_agg(tenant_id::text || '/' || id, ', ' ORDER BY tenant_id, id) INTO remote_bindings FROM _pm_seed WHERE remote_recall;
  IF remote_bindings IS NOT NULL THEN
    RAISE EXCEPTION 'Move or disable active remote memory registry bindings before migrating projects (tenant/project): %', remote_bindings;
  END IF;

  FOR t_id IN SELECT DISTINCT tenant_id FROM _pm_seed ORDER BY tenant_id LOOP
    PERFORM set_config('qm.tenant_id', t_id::text, true);
    TRUNCATE _pm_trig_plan, _pm_web_roster, _pm_project, _pm_chat, _pm_live_thread, _pm_alias, _pm_identity, _pm_dm_pairs, _pm_channel_member, _pm_member, _pm_audience;
    v_mutated := ARRAY[]::text[];
    INSERT INTO _pm_project(id, old_scope, project, channel, has_assets)
    SELECT id, old_scope, project, nullif(project #>> '{slackChannel,channelId}', ''), has_assets FROM _pm_seed WHERE tenant_id = t_id;

    WITH RECURSIVE tree AS (
      SELECT s.id, s.thread_ref, s.thread_ref AS root_ref, x.id AS project_id, x.old_scope
      FROM _pm_project x JOIN public.sessions s ON s.tenant_id = t_id AND s.scope_id = x.old_scope
      WHERE NOT EXISTS (SELECT FROM public.sessions parent WHERE parent.tenant_id = t_id
        AND parent.id = s.parent_session_id AND parent.scope_id = s.scope_id)
      UNION ALL
      SELECT s.id, s.thread_ref, tree.root_ref, tree.project_id, tree.old_scope
      FROM tree JOIN public.sessions s ON s.tenant_id = t_id AND s.parent_session_id = tree.id AND s.scope_id = tree.old_scope
    )
    INSERT INTO _pm_chat SELECT id, thread_ref, root_ref, project_id, starts_with(root_ref, 'web:') FROM tree;
    IF EXISTS (SELECT FROM _pm_project x JOIN public.sessions s ON s.tenant_id = t_id AND s.scope_id = x.old_scope
      WHERE NOT EXISTS (SELECT FROM _pm_chat c WHERE c.session_id = s.id)) THEN
      RAISE EXCEPTION 'Cannot rehome a project conversation without a root';
    END IF;

    INSERT INTO _pm_alias
    SELECT raw, pg_temp._pm_fold(raw)
    FROM (
      SELECT project->>'ownerId' AS raw FROM _pm_project
      UNION SELECT jsonb_array_elements_text(project->'memberIds') FROM _pm_project
      UNION SELECT i.author FROM _pm_chat c JOIN public.items i ON i.tenant_id = t_id AND i.session_id = c.session_id
        WHERE c.is_web AND i.kind IN ('UserMessage', 'SteeringMessage') AND i.hidden IS DISTINCT FROM true
          AND i.body->>'speakerId' = i.author AND NOT (i.body @> '{"overheard":true}')
    ) a WHERE nullif(btrim(raw), '') IS NOT NULL AND NOT starts_with(btrim(raw), 'system:');

    FOR entry IN SELECT DISTINCT folded FROM _pm_alias a
      WHERE NOT EXISTS (SELECT FROM public.user_links l WHERE l.tenant_id = t_id AND l.alias_id = a.folded)
      AND NOT EXISTS (SELECT FROM public.users u WHERE u.tenant_id = t_id AND u.id::text = a.folded)
      ORDER BY folded
    LOOP
      IF pg_input_is_valid(entry.folded, 'uuid') THEN
        RAISE EXCEPTION 'Cannot determine a canonical alias for a project principal';
      END IF;
      hashed := sha256(decode('8f0b6a523c1e5d7a9b4e2f6c1d8a7e30', 'hex') || convert_to(entry.folded, 'UTF8'));
      hashed := set_byte(hashed, 6, (get_byte(hashed, 6) & 15) | 128);
      hashed := set_byte(hashed, 8, (get_byte(hashed, 8) & 63) | 128);
      INSERT INTO public.users(tenant_id, id, primary_alias)
      VALUES (t_id, encode(substring(hashed FOR 16), 'hex')::uuid, entry.folded)
      ON CONFLICT DO NOTHING RETURNING id INTO fresh;
      IF NOT FOUND THEN
        INSERT INTO public.users(tenant_id, primary_alias) VALUES (t_id, entry.folded)
        ON CONFLICT DO NOTHING RETURNING id INTO fresh;
      END IF;
      IF fresh IS NOT NULL THEN
        INSERT INTO public.user_links(tenant_id, alias_id, user_id, evidence, created_at)
        VALUES (t_id, entry.folded, fresh, 'primary', now()) ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN DELETE FROM public.users WHERE tenant_id = t_id AND id = fresh; END IF;
      END IF;
    END LOOP;

    WITH known AS MATERIALIZED (
      SELECT alias_id, user_id FROM public.user_links WHERE tenant_id = t_id
      UNION SELECT u.id::text, u.id FROM public.users u WHERE u.tenant_id = t_id
    ), refs AS (
      SELECT alias_id, user_id FROM known
      UNION SELECT a.raw, k.user_id FROM _pm_alias a JOIN known k ON k.alias_id = a.folded
    )
    INSERT INTO _pm_identity
    SELECT r.alias_id, u.primary_alias, u.id, u.offboarded_at IS NULL AND u.kind = 'person'
      AND NOT starts_with(u.primary_alias, 'system:')
      AND NOT EXISTS (SELECT FROM _pm_inactive i WHERE i.tenant_id = t_id AND i.alias IN (pg_temp._pm_fold(u.primary_alias), u.id::text))
    FROM refs r JOIN public.users u ON u.tenant_id = t_id AND u.id = r.user_id;
    IF EXISTS (SELECT FROM _pm_alias a LEFT JOIN _pm_identity i ON i.alias_id = a.raw
      WHERE i.user_id IS NULL OR pg_input_is_valid(i.alias, 'uuid')) THEN
      RAISE EXCEPTION 'Cannot resolve a project principal to a canonical alias';
    END IF;
    UPDATE _pm_project x SET owner_id = i.user_id, owner_alias = i.alias, owner_active = i.active
    FROM _pm_identity i WHERE i.alias_id = x.project->>'ownerId';
    SELECT string_agg(x.id, ', ' ORDER BY x.id) INTO orphan_projects FROM _pm_project x
    WHERE EXISTS (SELECT FROM _pm_inactive i WHERE i.tenant_id = t_id AND i.invited_guest
      AND i.alias IN (x.owner_alias, x.owner_id::text, pg_temp._pm_fold(x.project->>'ownerId')));
    IF orphan_projects IS NOT NULL THEN
      RAISE EXCEPTION 'Reconcile owners with a live web invitation and a guest or bot directory identity before migrating tenant % projects %', t_id, orphan_projects;
    END IF;
    IF EXISTS (SELECT FROM _pm_project WHERE owner_id IS NULL AND has_assets) THEN
      RAISE EXCEPTION 'Repair the missing project owner before migrating (tenant/project): %', (
        SELECT string_agg(t_id::text || '/' || id, ', ' ORDER BY id) FROM _pm_project WHERE owner_id IS NULL AND has_assets);
    END IF;
    INSERT INTO _pm_member
    SELECT x.id, i.alias, i.user_id, min(m.ord)
    FROM _pm_project x CROSS JOIN LATERAL jsonb_array_elements_text(
      jsonb_build_array(x.project->>'ownerId') || coalesce(x.project->'memberIds', '[]')
    ) WITH ORDINALITY m(raw, ord)
    JOIN _pm_identity i ON i.alias_id = m.raw AND i.active GROUP BY x.id, i.alias, i.user_id;
    INSERT INTO _pm_audience SELECT project_id, 'personal:' || user_id::text FROM _pm_member
    UNION ALL SELECT id, 'channel:' || channel FROM _pm_project WHERE channel IS NOT NULL;

    UPDATE _pm_project x SET action = 'skip' FROM _pm_seed s WHERE s.tenant_id = t_id AND s.id = x.id
      AND NOT x.has_assets AND (x.owner_active IS NOT TRUE OR s.stale_org);
    SELECT string_agg(x.id, ', ' ORDER BY x.id) INTO orphan_projects FROM _pm_project x
    WHERE x.action <> 'skip' AND NOT x.owner_active AND EXISTS (SELECT FROM _pm_member m WHERE m.project_id = x.id);
    handover_admin := false;
    IF orphan_projects IS NOT NULL THEN
      WITH signals(raw, flag) AS (
        SELECT a.principal_id, 'admin' FROM public.admin_grants a WHERE a.tenant_id = t_id AND a.role = 'org_admin'
          AND NOT EXISTS (SELECT FROM _pm_project retiring WHERE retiring.old_scope = a.scope_id)
        UNION ALL SELECT id::text, 'inactive' FROM public.users WHERE tenant_id = t_id AND offboarded_at IS NOT NULL
        UNION ALL SELECT json->>'principalId', CASE json->>'source' WHEN 'directory-sync' THEN 'sync' ELSE 'inactive' END
          FROM public.deactivated_principals WHERE tenant_id = t_id
        UNION ALL SELECT json->>'email', CASE WHEN pg_temp._pm_live_invite(json, now_ms)
          THEN 'live_invite' ELSE 'inactive' END FROM public.external_members WHERE tenant_id = t_id
      ), keys AS (
        SELECT pg_temp._pm_fold(raw) AS key, flag FROM signals WHERE pg_temp._pm_fold(raw) IS NOT NULL
      ), admins AS (
        SELECT CASE WHEN bool_or(k.flag = 'inactive') THEN 0
          WHEN bool_or(k.flag = 'sync') AND NOT bool_or(k.flag = 'live_invite') THEN 1 ELSE 2 END AS eligibility
        FROM keys k LEFT JOIN _pm_identity i ON i.alias_id = k.key
        GROUP BY coalesce(i.user_id::text, k.key) HAVING bool_or(k.flag = 'admin')
      )
      SELECT CASE coalesce(max(eligibility),0) WHEN 2 THEN true WHEN 0 THEN false END INTO handover_admin FROM admins;
      IF handover_admin IS NULL THEN
        RAISE EXCEPTION 'Reconcile directory-sync admin eligibility on the previous release before migrating tenant % projects %', t_id, orphan_projects;
      END IF;
    END IF;
    UPDATE _pm_project p SET pinned_bot = a.persona_id FROM public.persona_access a
    WHERE a.tenant_id = t_id AND a.pinned AND a.grantee_scope_id = p.old_scope;
    UPDATE _pm_project x SET bot = CASE WHEN EXISTS (
      SELECT FROM public.personas b WHERE b.tenant_id = t_id AND b.id = x.id
    ) THEN encode(sha256(convert_to(t_id::text || ':project-bot:' || x.id, 'UTF8')), 'hex')::char(32)::uuid::text ELSE x.id END
    WHERE x.action = 'create';
    UPDATE _pm_project p SET
      channel_has_roster = (
        EXISTS (
          SELECT FROM public.directory_channels dc
          WHERE dc.tenant_id = t_id AND dc.org_id = p.project->>'orgId' AND dc.channel_id = p.channel
            AND (dc.roster_known OR dc.observed_at IS NOT NULL)
        )
        OR EXISTS (
          SELECT FROM public.directory_channel_members dcm
          WHERE dcm.tenant_id = t_id AND dcm.org_id = p.project->>'orgId' AND dcm.channel_id = p.channel
        )
      ),
      channel_is_private = (
        SELECT dc.is_private FROM public.directory_channels dc
        WHERE dc.tenant_id = t_id AND dc.org_id = p.project->>'orgId' AND dc.channel_id = p.channel
        LIMIT 1
      )
    WHERE p.action <> 'skip' AND p.channel IS NOT NULL;

    INSERT INTO _pm_dm_pairs(org_id, p_key, s_key)
    SELECT dm.org_id, pg_temp._pm_fold(dm.principal_id), pg_temp._pm_fold(dm.slack_id)
    FROM public.directory_members dm WHERE dm.tenant_id = t_id;

    WITH raw_channel_members AS (
      SELECT p.id AS project_id, p.project->>'orgId' AS org_id, pg_temp._pm_fold(dcm.principal_id) AS m_key
      FROM _pm_project p
      JOIN public.directory_channel_members dcm
        ON dcm.tenant_id = t_id AND dcm.org_id = p.project->>'orgId' AND dcm.channel_id = p.channel
      WHERE p.action <> 'skip' AND p.channel IS NOT NULL AND p.channel_has_roster
        AND pg_temp._pm_fold(dcm.principal_id) IS NOT NULL
      UNION
      SELECT p.id AS project_id, p.project->>'orgId' AS org_id, pg_temp._pm_fold(cm.val) AS m_key
      FROM _pm_project p
      CROSS JOIN LATERAL jsonb_array_elements_text(p.project->'channelMemberIds') cm(val)
      WHERE p.action <> 'skip' AND p.channel IS NOT NULL AND NOT p.channel_has_roster
        AND pg_temp._pm_fold(cm.val) IS NOT NULL
    )
    INSERT INTO _pm_channel_member(project_id, key_val, user_id)
    SELECT r.project_id, r.m_key AS key_val, i.user_id
    FROM raw_channel_members r
    LEFT JOIN _pm_identity i ON i.alias_id = r.m_key OR i.alias = r.m_key
    UNION
    SELECT r.project_id, dm.p_key, i.user_id
    FROM raw_channel_members r
    JOIN _pm_dm_pairs dm ON dm.org_id = r.org_id AND dm.s_key = r.m_key AND dm.p_key IS NOT NULL
    LEFT JOIN _pm_identity i ON i.alias_id = dm.p_key OR i.alias = dm.p_key
    UNION
    SELECT r.project_id, dm.s_key, i.user_id
    FROM raw_channel_members r
    JOIN _pm_dm_pairs dm ON dm.org_id = r.org_id AND dm.p_key = r.m_key AND dm.s_key IS NOT NULL
    LEFT JOIN _pm_identity i ON i.alias_id = dm.s_key OR i.alias = dm.s_key;

    WITH web_chats AS (
      SELECT c.session_id, c.project_id, c.root_ref, c.thread_ref
      FROM _pm_chat c
      JOIN _pm_project p ON p.id = c.project_id
      WHERE c.is_web AND p.bot IS NOT NULL
    ), current_access(project_id, root_ref, alias) AS (
      SELECT c.project_id, c.root_ref, pt.principal_id FROM web_chats c
      JOIN public.participants pt ON pt.tenant_id = t_id AND pt.session_id = c.session_id
      WHERE c.thread_ref = c.root_ref
      UNION ALL
      SELECT project_id, NULL::text, key_val FROM _pm_channel_member
    ), authorized AS (
      SELECT a.project_id, a.root_ref, u.user_id FROM current_access a
      JOIN _pm_identity u ON u.alias_id = pg_temp._pm_fold(a.alias)
    )
    INSERT INTO _pm_web_roster (project_id, root_ref, alias)
    SELECT DISTINCT chat.project_id, chat.root_ref, m.alias
    FROM web_chats chat
    JOIN _pm_member m ON m.project_id = chat.project_id
    UNION
    SELECT DISTINCT chat.project_id, chat.root_ref, id.alias
    FROM web_chats chat
    JOIN public.items i
      ON i.tenant_id = t_id AND i.session_id = chat.session_id
     AND i.author IS NOT NULL
     AND i.author NOT LIKE 'system:%'
     AND i.kind IN ('UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind)
     AND NOT (i.body @> '{"overheard":true}'::jsonb)
     AND i.hidden IS DISTINCT FROM true
     AND i.body ->> 'speakerId' = i.author
    JOIN _pm_identity id
      ON id.active
     AND id.alias_id = pg_temp._pm_fold(i.author)
    WHERE EXISTS (SELECT FROM authorized a WHERE a.project_id = chat.project_id AND a.user_id = id.user_id
      AND (a.root_ref IS NULL OR a.root_ref = chat.root_ref))
    ON CONFLICT (project_id, root_ref, alias) DO NOTHING;

    FOREACH v_tbl IN ARRAY ARRAY['loops', 'crons', 'webhooks', 'monitors'] LOOP
      EXECUTE format(
        $plan$
        WITH src AS (
          SELECT
            t.id, t.json AS orig_json,
            p_own.id AS own_pid, p_cb.bot AS cb_bot, p_dest.id AS dest_pid,
            %2$s AS is_loop_bound, %3$s AS bound_scope, %4$s AS bound_owner,
            %5$s AS bound_target_pid, %6$s AS bound_target_org,
            %7$s AS fallback_ref, (%8$s) AS is_active
          FROM public.%1$I t
          LEFT JOIN _pm_project p_own ON p_own.old_scope = t.json->>'ownerScopeId' AND p_own.bot IS NOT NULL
          LEFT JOIN _pm_project p_cb ON 'system:' || p_cb.old_scope = t.json->>'createdBy' AND p_cb.bot IS NOT NULL
          LEFT JOIN LATERAL (
            SELECT p.id FROM _pm_project p
            WHERE jsonb_typeof(t.json->'destination') = 'object'
              AND (t.json->'destination'->>'audienceScopeId' = p.old_scope OR t.json->'destination'->'project'->>'id' = p.id)
            ORDER BY (t.json->'destination'->>'audienceScopeId' = p.old_scope) DESC, p.id
            LIMIT 1
          ) p_dest ON true
          %9$s
          WHERE t.tenant_id = $1 AND (p_own.id IS NOT NULL OR p_cb.id IS NOT NULL OR p_dest.id IS NOT NULL)
        ),
        parsed AS (
          SELECT
            tr.id, tr.orig_json, tr.cb_bot, tr.is_loop_bound, tr.bound_scope, tr.bound_owner,
            tr.bound_target_pid, tr.bound_target_org, tr.fallback_ref, tr.is_active,
            po.id AS own_pid, po.old_scope AS own_old, po.bot AS own_bot, po.channel AS own_chan, 'persona:' || po.bot AS bot_scope,
            pd.id AS dest_pid, pd.old_scope AS dest_old, pd.bot AS dest_bot, pd.action AS dest_action,
            COALESCE(pd.id, po.id) AS eff_pid,
            COALESCE(pd.old_scope, po.old_scope) AS eff_old,
            COALESCE(pd.channel, po.channel) AS eff_chan,
            tr.orig_json->>'owner' AS raw_owner,
            nullif(btrim(tr.orig_json->>'createdBy'), '') AS raw_created_by,
            (po.id IS NOT NULL AND tr.orig_json->>'owner' = 'system:' || po.old_scope) AS is_sys,
            CASE WHEN jsonb_typeof(tr.orig_json->'destination') = 'object' THEN tr.orig_json->'destination' END AS dest,
            NULLIF(split_part(btrim(COALESCE(tr.orig_json->'destination'->>'target', '')), ':', 1), '') AS dest_head
          FROM src tr
          LEFT JOIN _pm_project po ON po.id = tr.own_pid
          LEFT JOIN _pm_project pd ON pd.id = tr.dest_pid
        ),
        homes AS (
          SELECT
            pa.*,
            CASE
              WHEN pa.cb_bot IS NOT NULL THEN 'system:persona:' || pa.cb_bot
              WHEN pa.raw_created_by IS NOT NULL THEN pa.orig_json->>'createdBy'
              WHEN pa.is_sys THEN 'system:' || pa.bot_scope
              WHEN pa.own_pid IS NOT NULL THEN pa.raw_owner
            END AS creator,
            CASE
              WHEN pa.own_pid IS NULL THEN NULL
              WHEN own_chat.root_ref IS NOT NULL AND (
                pa.dest IS NULL OR pa.dest->>'audienceScopeId' IS NULL
                OR pa.dest->>'audienceScopeId' IN (pa.own_old, 'group:' || own_chat.root_ref)
              ) THEN 'group:' || own_chat.root_ref
              WHEN pa.dest IS NOT NULL AND pa.dest->>'type' = 'slack'
                AND pa.own_chan IS NOT NULL AND pa.dest_head = pa.own_chan AND left(pa.dest_head, 1) NOT IN ('D','U','W')
                AND (pa.dest->>'audienceScopeId' IS NULL OR pa.dest->>'audienceScopeId' IN (pa.own_old, 'channel:' || pa.own_chan))
              THEN 'channel:' || pa.own_chan
            END AS owner_home,
            pg_temp._pm_home($1, pa.dest, pa.eff_old, pa.eff_chan, 'group:' || dest_chat.root_ref) AS dest_home
          FROM parsed pa
          LEFT JOIN LATERAL (
            SELECT c.root_ref FROM _pm_chat c
            WHERE pa.own_pid IS NOT NULL AND c.project_id = pa.own_pid AND c.is_web
              AND (
                (pa.dest IS NOT NULL AND pa.dest->>'type' = 'web' AND c.thread_ref = pa.dest->>'target')
                OR (pa.dest IS NULL AND pa.fallback_ref IS NOT NULL AND c.thread_ref = pa.fallback_ref)
              )
            LIMIT 1
          ) own_chat ON true
          LEFT JOIN LATERAL (
            SELECT c.root_ref FROM _pm_chat c
            WHERE pa.eff_pid IS NOT NULL AND c.project_id = pa.eff_pid AND c.is_web
              AND pa.dest IS NOT NULL AND pa.dest->>'type' = 'web' AND c.thread_ref = pa.dest->>'target'
            LIMIT 1
          ) dest_chat ON true
        ),
        routed AS (
          SELECT
            h.id, h.orig_json, h.own_pid, h.own_old, h.raw_owner, h.raw_created_by,
            h.is_sys, h.is_loop_bound, h.is_active, h.bound_target_pid, h.bound_target_org, h.fallback_ref,
            CASE
              WHEN h.own_pid IS NULL THEN h.orig_json->>'ownerScopeId'
              WHEN h.bound_scope IS NOT NULL THEN h.bound_scope
              WHEN h.is_sys THEN h.bot_scope
              ELSE COALESCE(h.owner_home, h.bot_scope)
            END AS new_scope,
            CASE
              WHEN h.own_pid IS NULL THEN h.raw_owner
              WHEN h.bound_owner IS NOT NULL THEN h.bound_owner
              WHEN h.is_sys THEN 'system:' || h.bot_scope
              WHEN $2 = 'crons' AND NOT starts_with(btrim(coalesce(h.creator, '')), 'system:') THEN h.creator
              ELSE h.raw_owner
            END AS new_owner,
            CASE
              WHEN h.own_pid IS NULL THEN false
              WHEN h.bound_owner IS NOT NULL THEN (NOT h.is_sys AND h.bound_owner = 'system:' || h.bound_scope)
              ELSE false
            END AS converted,
            h.creator AS new_created_by,
            CASE
              WHEN h.dest IS NULL OR (h.own_pid IS NULL AND h.dest_pid IS NULL) THEN NULL
              WHEN h.dest->>'audienceScopeId' = h.eff_old THEN
                CASE
                  WHEN h.dest_home IS NOT NULL THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.dest_home)
                  WHEN h.bound_scope IS NOT NULL AND (h.dest_old IS NULL OR h.dest_old = h.own_old) THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.bound_scope)
                  WHEN COALESCE(h.dest_bot, h.own_bot) IS NOT NULL AND COALESCE(h.dest_action, 'create') <> 'skip' THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', 'persona:' || COALESCE(h.dest_bot, h.own_bot))
                  ELSE h.dest - ARRAY['project', 'audienceScopeId']
                END
              WHEN h.own_pid IS NOT NULL AND NOT h.is_sys AND h.bound_scope IS NULL AND h.owner_home IS NOT NULL THEN
                (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.owner_home)
              ELSE h.dest - 'project'
            END AS new_dest
          FROM homes h
        )
        INSERT INTO _pm_trig_plan (
          tbl, id, orig_json, next_json, own_pid, own_old, raw_owner, raw_created_by,
          is_sys, is_loop_bound, is_active, new_scope, new_owner,
          bound_target_pid, bound_target_org, fallback_ref, converted
        )
        SELECT
          $2, r.id, r.orig_json,
          r.orig_json
          || CASE WHEN r.own_pid IS NOT NULL THEN jsonb_build_object('ownerScopeId', r.new_scope, 'owner', r.new_owner, 'createdBy', r.new_created_by) ELSE '{}'::jsonb END
          || CASE WHEN r.own_pid IS NULL AND r.new_created_by IS DISTINCT FROM (r.orig_json->>'createdBy') THEN jsonb_build_object('createdBy', r.new_created_by) ELSE '{}'::jsonb END
          || CASE WHEN r.new_dest IS NOT NULL THEN jsonb_build_object('destination', r.new_dest) ELSE '{}'::jsonb END,
          r.own_pid, r.own_old, r.raw_owner, r.raw_created_by,
          r.is_sys, r.is_loop_bound, r.is_active, r.new_scope, r.new_owner,
          r.bound_target_pid, r.bound_target_org, r.fallback_ref, r.converted
        FROM routed r
        $plan$,
        v_tbl,
        CASE WHEN v_tbl = 'crons' THEN 'bl.id IS NOT NULL' ELSE 'false' END,
        CASE WHEN v_tbl = 'crons' THEN $f$COALESCE(lp_plan.new_scope, bl.json->>'ownerScopeId')$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN $f$COALESCE(lp_plan.new_owner, bl.json->>'owner')$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN 'lp.id' ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN $f$lp.project->>'orgId'$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'monitors' THEN $f$t.json->>'threadRef'$f$ ELSE 'NULL::text' END,
        CASE v_tbl
          WHEN 'monitors' THEN $a$pg_temp._pm_live_monitor(t.json, $3)$a$
          WHEN 'loops' THEN $a$NOT (t.json @> '{"archived":true}') AND CASE WHEN t.json ? 'state' THEN t.json->>'state' = 'enabled' ELSE t.json @> '{"enabled":true}' END$a$
          WHEN 'webhooks' THEN $a$NOT (t.json @> '{"archived":true}') AND t.json @> '{"enabled":true}'$a$
          ELSE $a$NOT (t.json @> '{"archived":true}') AND t.json @> '{"enabled":true}' AND NOT (jsonb_typeof(t.json->'lastFiredAt') IS NOT DISTINCT FROM 'number' AND jsonb_typeof(t.json->'schedule') IS NOT DISTINCT FROM 'object' AND nullif(btrim(t.json #>> '{schedule,cron}'), '') IS NULL AND jsonb_typeof(t.json #> '{schedule,everyMs}') IS DISTINCT FROM 'number')$a$
        END,
        CASE WHEN v_tbl = 'crons' THEN
          $j$LEFT JOIN public.loops bl ON bl.tenant_id = $1 AND NULLIF(t.json->>'loopId', '') IS NOT NULL AND bl.id = t.json->>'loopId'
          LEFT JOIN _pm_trig_plan lp_plan ON lp_plan.tbl = 'loops' AND lp_plan.id = bl.id
          LEFT JOIN _pm_project lp ON lp.old_scope = bl.json->>'ownerScopeId' AND lp.bot IS NOT NULL$j$
        ELSE '' END
      ) USING t_id, v_tbl, now_ms;
    END LOOP;

    WITH active_plan AS (
      SELECT tp.*, p_own.project->>'orgId' AS own_org_id, rtrim(tp.tbl, 's') AS kind
      FROM _pm_trig_plan tp
      JOIN _pm_project p_own ON p_own.id = tp.own_pid
      WHERE tp.is_active
    ),
    checks AS (
      SELECT a.kind, a.id, a.own_pid AS project_id, a.own_pid AS check_project_id, a.own_org_id AS check_org_id, a.raw_owner AS raw_actor
      FROM active_plan a
      WHERE NOT a.is_sys
      UNION ALL
      SELECT a.kind, a.id, a.own_pid, a.own_pid, a.own_org_id, a.raw_created_by
      FROM active_plan a
      WHERE NOT a.is_sys AND NOT a.is_loop_bound AND a.raw_created_by IS NOT NULL AND NOT starts_with(a.raw_created_by, 'system:')
      UNION ALL
      SELECT a.kind, a.id, a.own_pid, a.bound_target_pid, COALESCE(a.bound_target_org, a.own_org_id), a.new_owner
      FROM active_plan a
      WHERE a.is_loop_bound AND NOT starts_with(coalesce(btrim(a.new_owner), ''), 'system:')
    ),
    actor_eval AS (
      SELECT
        c.kind, c.id, c.project_id, c.check_project_id,
        pg_temp._pm_fold(c.raw_actor) AS actor_key,
        EXISTS (
          SELECT FROM _pm_identity i WHERE i.alias_id = ANY(ak.keys) OR i.alias = ANY(ak.keys)
        ) AS has_identity,
        EXISTS (
          SELECT FROM _pm_identity i WHERE (i.alias_id = ANY(ak.keys) OR i.alias = ANY(ak.keys)) AND NOT i.active
        ) AS has_inactive_identity,
        EXISTS (
          SELECT FROM _pm_inactive inact WHERE inact.tenant_id = t_id AND inact.alias = ANY(ak.keys)
        ) AS in_inactive_table,
        pg_temp._pm_in_project(c.check_project_id, ak.keys) AS in_project_members,
        pg_temp._pm_in_channel(c.check_project_id, ak.keys) AS in_channel_members
      FROM checks c
      CROSS JOIN LATERAL (SELECT pg_temp._pm_actor_keys(c.raw_actor, c.check_org_id) AS keys) ak
    ),
    violations AS (
      SELECT DISTINCT project_id, kind, id
      FROM actor_eval
      WHERE actor_key IS NULL
        OR starts_with(actor_key, 'system:')
        OR has_inactive_identity
        OR in_inactive_table
        OR (NOT has_identity AND pg_input_is_valid(actor_key, 'uuid'))
        OR (check_project_id IS NOT NULL AND NOT in_project_members AND NOT in_channel_members)
    )
    SELECT string_agg(t_id::text || '/' || project_id || '/' || kind || '/' || id, ', ' ORDER BY project_id, kind, id)
    INTO blocked_automations
    FROM violations;
    IF blocked_automations IS NOT NULL THEN
      RAISE EXCEPTION 'Disable, archive, or transfer active project automations with revoked or removed human owners or creators before migrating (tenant/project/type/id): %', blocked_automations;
    END IF;

    WITH home_eval AS (
      SELECT
        tp.own_pid AS project_id,
        rtrim(tp.tbl, 's') AS kind,
        tp.id,
        tp.is_sys,
        tp.is_loop_bound,
        tp.raw_created_by,
        tp.new_scope,
        tp.new_owner,
        split_part(tp.new_scope, ':', 1) AS scope_kind,
        CASE WHEN strpos(tp.new_scope, ':') > 0 THEN substr(tp.new_scope, strpos(tp.new_scope, ':') + 1) ELSE '' END AS scope_ref,
        CASE WHEN tp.is_loop_bound THEN tp.bound_target_pid ELSE tp.own_pid END AS target_pid,
        COALESCE(CASE WHEN tp.is_loop_bound THEN tp.bound_target_org END, p_own.project->>'orgId') AS target_org,
        p_tgt.channel AS tgt_channel,
        p_tgt.channel_has_roster AS tgt_channel_has_roster,
        p_tgt.channel_is_private AS tgt_channel_is_private,
        (p_tgt.project ? 'channelMemberIds') AS tgt_has_chan_ids,
        ak.keys AS actor_keys,
        pg_temp._pm_in_project(CASE WHEN tp.is_loop_bound THEN tp.bound_target_pid ELSE tp.own_pid END, ak.keys) AS in_target_project,
        pg_temp._pm_in_channel(CASE WHEN tp.is_loop_bound THEN tp.bound_target_pid ELSE tp.own_pid END, ak.keys) AS in_target_channel,
        EXISTS (
          SELECT FROM _pm_web_roster wr
          JOIN _pm_identity i ON i.alias = wr.alias AND i.active
          WHERE wr.project_id = CASE WHEN tp.is_loop_bound THEN tp.bound_target_pid ELSE tp.own_pid END
            AND 'group:' || wr.root_ref = tp.new_scope
            AND (i.alias_id = ANY(ak.keys) OR i.alias = ANY(ak.keys) OR i.user_id::text = ANY(ak.keys))
        ) AS in_target_web
      FROM _pm_trig_plan tp
      JOIN _pm_project p_own ON p_own.id = tp.own_pid
      LEFT JOIN _pm_project p_tgt ON p_tgt.id = CASE WHEN tp.is_loop_bound THEN tp.bound_target_pid ELSE tp.own_pid END
      CROSS JOIN LATERAL (
        SELECT pg_temp._pm_actor_keys(tp.new_owner, COALESCE(CASE WHEN tp.is_loop_bound THEN tp.bound_target_org END, p_own.project->>'orgId')) AS keys
      ) ak
      WHERE tp.own_pid IS NOT NULL AND tp.is_active
    ),
    home_violations AS (
      SELECT DISTINCT h.project_id, h.kind, h.id
      FROM home_eval h
      WHERE (NOT h.is_sys AND NOT h.is_loop_bound AND h.raw_created_by IS NOT NULL AND starts_with(h.raw_created_by, 'system:'))
        OR (starts_with(coalesce(btrim(h.new_owner), ''), 'system:') AND (
          h.new_owner IS DISTINCT FROM 'system:' || h.new_scope
          OR (NOT h.is_sys AND NOT h.is_loop_bound)
        ))
        OR (NOT starts_with(coalesce(btrim(h.new_owner), ''), 'system:') AND CASE h.scope_kind
          WHEN 'persona' THEN
            CASE
              WHEN h.target_pid IS NOT NULL THEN NOT h.in_target_project AND NOT h.in_target_channel
              ELSE NOT EXISTS (
                SELECT FROM public.personas p
                JOIN public.persona_access pa ON pa.tenant_id = t_id AND pa.persona_id = p.id
                WHERE p.tenant_id = t_id AND p.id = h.scope_ref
                  AND (
                    pa.grantee_scope_id = 'org:' || h.target_org
                    OR (starts_with(pa.grantee_scope_id, 'personal:') AND pg_temp._pm_fold(substr(pa.grantee_scope_id, 10)) = ANY(h.actor_keys))
                    OR (starts_with(pa.grantee_scope_id, 'team:') AND EXISTS (
                      SELECT FROM public.team_members tm
                      WHERE tm.tenant_id = t_id AND tm.team_id = substr(pa.grantee_scope_id, 6) AND pg_temp._pm_fold(tm.principal_id) = ANY(h.actor_keys)
                    ))
                    OR (starts_with(pa.grantee_scope_id, 'channel:') AND EXISTS (
                      SELECT FROM public.directory_channel_members dcm
                      WHERE dcm.tenant_id = t_id AND (h.target_org IS NULL OR dcm.org_id = h.target_org)
                        AND dcm.channel_id = substr(pa.grantee_scope_id, 9) AND pg_temp._pm_fold(dcm.principal_id) = ANY(h.actor_keys)
                    ))
                    OR (starts_with(pa.grantee_scope_id, 'group:') AND (
                      (starts_with(substr(pa.grantee_scope_id, 7), 'web:') AND EXISTS (
                        SELECT FROM public.sessions s
                        JOIN public.participants pt ON pt.tenant_id = t_id AND pt.session_id = s.id
                        WHERE s.tenant_id = t_id AND s.scope_id = pa.grantee_scope_id AND pg_temp._pm_fold(pt.principal_id) = ANY(h.actor_keys)
                      ))
                      OR (NOT starts_with(substr(pa.grantee_scope_id, 7), 'web:') AND EXISTS (
                        SELECT FROM public.directory_group_members dgm
                        WHERE dgm.tenant_id = t_id AND (h.target_org IS NULL OR dgm.org_id = h.target_org)
                          AND dgm.group_id = substr(pa.grantee_scope_id, 7) AND pg_temp._pm_fold(dgm.principal_id) = ANY(h.actor_keys)
                      ))
                    ))
                  )
              )
            END
          WHEN 'channel' THEN
            CASE
              WHEN h.target_pid IS NOT NULL AND h.scope_ref = h.tgt_channel THEN
                h.tgt_channel_is_private IS NOT FALSE
                AND (h.tgt_channel_is_private IS TRUE OR h.tgt_channel_has_roster OR h.tgt_has_chan_ids)
                AND NOT h.in_target_channel
              ELSE
                EXISTS (
                  SELECT FROM public.directory_channels dc
                  WHERE dc.tenant_id = t_id AND (h.target_org IS NULL OR dc.org_id = h.target_org)
                    AND dc.channel_id = h.scope_ref AND dc.is_private = true
                )
                AND NOT EXISTS (
                  SELECT FROM public.directory_channel_members dcm
                  WHERE dcm.tenant_id = t_id AND (h.target_org IS NULL OR dcm.org_id = h.target_org)
                    AND dcm.channel_id = h.scope_ref AND pg_temp._pm_fold(dcm.principal_id) = ANY(h.actor_keys)
                )
            END
          WHEN 'group' THEN
            CASE
              WHEN h.target_pid IS NOT NULL THEN NOT h.in_target_web
              WHEN starts_with(h.scope_ref, 'web:') THEN NOT EXISTS (
                SELECT FROM public.sessions s
                JOIN public.participants pt ON pt.tenant_id = t_id AND pt.session_id = s.id
                WHERE s.tenant_id = t_id AND s.scope_id = h.new_scope AND pg_temp._pm_fold(pt.principal_id) = ANY(h.actor_keys)
              )
              ELSE EXISTS (
                SELECT FROM public.directory_group_members dgm
                WHERE dgm.tenant_id = t_id AND (h.target_org IS NULL OR dgm.org_id = h.target_org) AND dgm.group_id = h.scope_ref
              ) AND NOT EXISTS (
                SELECT FROM public.directory_group_members dgm
                WHERE dgm.tenant_id = t_id AND (h.target_org IS NULL OR dgm.org_id = h.target_org)
                  AND dgm.group_id = h.scope_ref AND pg_temp._pm_fold(dgm.principal_id) = ANY(h.actor_keys)
              )
            END
          WHEN 'team' THEN NOT EXISTS (
            SELECT FROM public.team_members tm
            WHERE tm.tenant_id = t_id AND tm.team_id = h.scope_ref AND pg_temp._pm_fold(tm.principal_id) = ANY(h.actor_keys)
          )
          WHEN 'org' THEN h.target_org IS NOT NULL AND h.scope_ref IS DISTINCT FROM h.target_org
          WHEN 'personal' THEN NOT (
            pg_temp._pm_fold(h.scope_ref) = ANY(h.actor_keys)
            OR EXISTS (
              SELECT FROM _pm_identity i
              WHERE i.alias_id = pg_temp._pm_fold(h.scope_ref) AND (i.alias = ANY(h.actor_keys) OR i.user_id::text = ANY(h.actor_keys))
            )
          )
          ELSE true
        END)
    )
    SELECT string_agg(t_id::text || '/' || project_id || '/' || kind || '/' || id, ', ' ORDER BY project_id, kind, id)
    INTO blocked_homes
    FROM home_violations;
    IF blocked_homes IS NOT NULL THEN
      RAISE EXCEPTION 'Rehome, transfer, or disable active project automations whose post-cutover owner or creator cannot act in the resulting home before migrating (tenant/project/type/id): %', blocked_homes;
    END IF;

    INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
    SELECT t_id, now_ms, 'system', 'project.migration.org_id_mismatch', x.id, x.old_scope, x.project->>'orgId'
    FROM _pm_seed x WHERE x.tenant_id = t_id AND x.stale_org;

    WITH created AS (
      INSERT INTO public.personas(tenant_id, id, name, instructions, icon, created_by, created_at, updated_at)
      SELECT t_id, p.bot, coalesce(nullif(btrim(p.project->>'name'), ''), 'Untitled project'),
        concat_ws(E'\n\n---\n\n', nullif(btrim(s.json->>'content'), ''), nullif(btrim(cp.orders), '')),
        nullif(p.project->'icon', 'null'), p.owner_id,
        to_timestamp((p.project->>'createdAt')::double precision / 1000), to_timestamp((p.project->>'updatedAt')::double precision / 1000)
      FROM _pm_project p LEFT JOIN public.soul_configs s ON s.tenant_id = t_id AND s.id = p.old_scope
      LEFT JOIN public.channel_policy cp ON cp.tenant_id = t_id AND cp.org_id = p.project->>'orgId' AND cp.container = 'web-project-' || p.id
      WHERE p.bot IS NOT NULL
      RETURNING *
    )
    INSERT INTO public.persona_versions(tenant_id, persona_id, version, name, description, instructions, icon, edited_by, edited_at)
    SELECT t_id, id, 1, name, description, instructions, icon, created_by, updated_at FROM created;

    INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
    SELECT t_id, bot, 'personal:' || owner_id::text, 'owner', owner_id FROM _pm_project WHERE bot IS NOT NULL;
    IF NOT handover_admin THEN
      WITH successors AS (
        SELECT DISTINCT ON (p.id) p.id, p.bot, p.owner_id, m.user_id
        FROM _pm_project p JOIN _pm_member m ON m.project_id = p.id
        WHERE p.bot IS NOT NULL AND NOT p.owner_active ORDER BY p.id, m.position, m.alias
      ), granted AS (
        INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
        SELECT t_id, bot, 'personal:' || user_id::text, 'owner', owner_id FROM successors RETURNING persona_id
      )
      INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label)
      SELECT t_id, now_ms, 'system', 'project.migration.owner_handover_no_admin', s.id, 'persona:' || s.bot
      FROM successors s JOIN granted g ON g.persona_id = s.bot;
    END IF;
    INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
    SELECT t_id, p.bot, a.grantee, CASE WHEN starts_with(a.grantee, 'channel:') THEN 'read' ELSE 'write' END, p.owner_id
    FROM _pm_project p JOIN _pm_audience a ON a.project_id = p.id WHERE p.bot IS NOT NULL
    ON CONFLICT DO NOTHING;
    DELETE FROM public.persona_access access USING _pm_project x
    WHERE access.tenant_id = t_id AND access.grantee_scope_id = x.old_scope;
    DELETE FROM public.soul_configs s USING _pm_project x WHERE s.tenant_id = t_id AND s.id = x.old_scope;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'soul_configs'); END IF;
    DELETE FROM public.soul_history s USING _pm_project x WHERE s.tenant_id = t_id AND s.json->>'scopeId' = x.old_scope;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'soul_history'); END IF;
    DELETE FROM public.channel_policy cp USING _pm_project x
    WHERE cp.tenant_id = t_id AND cp.org_id = x.project->>'orgId' AND cp.container = 'web-project-' || x.id;
    DELETE FROM public.channel_policy_history cp USING _pm_project x
    WHERE cp.tenant_id = t_id AND cp.org_id = x.project->>'orgId' AND cp.container = 'web-project-' || x.id;


    WITH existing_mapped AS (
      SELECT
        pt.session_id,
        COALESCE(id.alias, pt.principal_id) AS alias,
        (pt.principal_id = COALESCE(id.alias, pt.principal_id)) AS is_canonical,
        pt.title, pt.archived, pt.pinned, pt.color, pt.read_at, pt.notified_at
      FROM public.participants pt
      JOIN _pm_chat c ON c.session_id = pt.session_id AND c.is_web
      JOIN _pm_project p ON p.id = c.project_id AND p.bot IS NOT NULL
      LEFT JOIN _pm_identity id
        ON id.alias_id = pg_temp._pm_fold(pt.principal_id)
      WHERE pt.tenant_id = t_id
    )
    INSERT INTO public.participants (tenant_id, session_id, principal_id, title, archived, pinned, color, read_at, notified_at)
    SELECT
      t_id, c.session_id, r.alias,
      (array_agg(em.title ORDER BY em.is_canonical DESC, em.read_at DESC NULLS LAST) FILTER (WHERE em.title IS NOT NULL))[1],
      COALESCE(bool_and(em.archived), false),
      COALESCE(bool_or(em.pinned), false),
      (array_agg(em.color ORDER BY em.is_canonical DESC, em.read_at DESC NULLS LAST) FILTER (WHERE em.color IS NOT NULL))[1],
      max(em.read_at), max(em.notified_at)
    FROM _pm_chat c
    JOIN _pm_web_roster r ON r.project_id = c.project_id AND r.root_ref = c.root_ref
    LEFT JOIN existing_mapped em ON em.session_id = c.session_id AND em.alias = r.alias
    WHERE c.is_web
    GROUP BY c.session_id, r.alias
    ON CONFLICT (tenant_id, session_id, principal_id) DO UPDATE SET
      title = COALESCE(public.participants.title, EXCLUDED.title),
      archived = public.participants.archived AND EXCLUDED.archived,
      pinned = public.participants.pinned OR EXCLUDED.pinned,
      color = COALESCE(public.participants.color, EXCLUDED.color),
      read_at = GREATEST(public.participants.read_at, EXCLUDED.read_at),
      notified_at = GREATEST(public.participants.notified_at, EXCLUDED.notified_at);

    DELETE FROM public.participants pt
    USING _pm_chat c
    JOIN _pm_project p ON p.id = c.project_id
    WHERE pt.tenant_id = t_id AND pt.session_id = c.session_id AND c.is_web AND p.bot IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM _pm_web_roster r
        WHERE r.project_id = c.project_id AND r.root_ref = c.root_ref AND r.alias = pt.principal_id
      );

    WITH web_tree AS (
      SELECT
        chat.project_id, chat.root_ref,
        COALESCE(jsonb_agg(r.alias ORDER BY r.alias COLLATE "C") FILTER (WHERE r.alias IS NOT NULL), '[]'::jsonb) AS participant_ids,
        left(encode(sha256(COALESCE(string_agg(convert_to(r.alias, 'UTF8'), '\x00'::bytea ORDER BY r.alias COLLATE "C") FILTER (WHERE r.alias IS NOT NULL), ''::bytea)), 'hex'), 16) AS scope_version,
        COALESCE(jsonb_agg(jsonb_build_object('id', r.alias, 'type', 'internal') ORDER BY r.alias COLLATE "C") FILTER (WHERE r.alias IS NOT NULL), '[]'::jsonb) AS audience
      FROM (
        SELECT DISTINCT c.project_id, c.root_ref
        FROM _pm_chat c JOIN _pm_project p ON p.id = c.project_id
        WHERE c.is_web AND p.bot IS NOT NULL
      ) chat
      LEFT JOIN _pm_web_roster r ON r.project_id = chat.project_id AND r.root_ref = chat.root_ref
      GROUP BY chat.project_id, chat.root_ref
    )
    UPDATE public.sessions s
    SET
      type = 'group',
      fire_and_forget = false,
      scope_id = 'group:' || c.root_ref,
      persona_id = coalesce(s.persona_id, p.pinned_bot, p.bot),
      spawn_meta = CASE
        WHEN s.spawn_meta IS NOT NULL AND pg_input_is_valid(s.spawn_meta, 'jsonb') AND jsonb_typeof(s.spawn_meta::jsonb) = 'object' THEN (
          s.spawn_meta::jsonb
          || CASE WHEN s.spawn_meta::jsonb ? 'sessionParticipantIds' THEN jsonb_build_object('sessionParticipantIds', wt.participant_ids) ELSE '{}'::jsonb END
          || CASE WHEN s.spawn_meta::jsonb ? 'scopeVersion' THEN jsonb_build_object('scopeVersion', wt.scope_version) ELSE '{}'::jsonb END
          || CASE WHEN jsonb_typeof(s.spawn_meta::jsonb -> 'conversation') = 'object' THEN
               jsonb_build_object(
                 'conversation',
                 ((s.spawn_meta::jsonb -> 'conversation') - 'isPrivate' - 'isMpim' - 'teamIds')
                   || jsonb_build_object('kind', 'group', 'channelRef', c.root_ref)
                   || CASE WHEN (s.spawn_meta::jsonb -> 'conversation') ? 'audience' THEN jsonb_build_object('audience', wt.audience) ELSE '{}'::jsonb END
                   || CASE WHEN (s.spawn_meta::jsonb -> 'conversation') ? 'publishMembers' THEN jsonb_build_object('publishMembers', wt.audience) ELSE '{}'::jsonb END
               )
             ELSE '{}'::jsonb END
          || CASE WHEN jsonb_typeof(s.spawn_meta::jsonb -> 'origin' -> 'destination') = 'object'
               AND (s.spawn_meta::jsonb -> 'origin' -> 'destination' ->> 'audienceScopeId' = p.old_scope
                 OR s.spawn_meta::jsonb -> 'origin' -> 'destination' -> 'project' ->> 'id' = p.id) THEN
               jsonb_build_object('origin', jsonb_set(s.spawn_meta::jsonb -> 'origin', '{destination}',
                 pg_temp._pm_dest(
                   t_id,
                   s.spawn_meta::jsonb -> 'origin' -> 'destination',
                   p.old_scope,
                   p.bot,
                   p.channel,
                   CASE WHEN s.spawn_meta::jsonb -> 'origin' -> 'destination' ->> 'type' = 'web' THEN COALESCE(
                     (SELECT 'group:' || c2.root_ref FROM _pm_chat c2
                      WHERE c2.project_id = p.id AND c2.is_web
                        AND c2.thread_ref = s.spawn_meta::jsonb -> 'origin' -> 'destination' ->> 'target'
                      LIMIT 1),
                     (SELECT s_np.scope_id FROM public.sessions s_np
                      WHERE s_np.tenant_id = t_id
                        AND s_np.thread_ref = s.spawn_meta::jsonb -> 'origin' -> 'destination' ->> 'target'
                        AND s_np.scope_id LIKE 'group:%' AND s_np.scope_id NOT LIKE 'group:web-project-%'
                        AND NOT EXISTS (SELECT 1 FROM _pm_chat c_any WHERE c_any.session_id = s_np.id)
                      LIMIT 1)
                   ) END
                 ), false))
             ELSE '{}'::jsonb END
        )::text
        ELSE s.spawn_meta
      END
    FROM _pm_chat c
    JOIN _pm_project p ON p.id = c.project_id
    JOIN web_tree wt ON wt.project_id = c.project_id AND wt.root_ref = c.root_ref
    WHERE s.tenant_id = t_id AND s.id = c.session_id AND c.is_web AND p.bot IS NOT NULL;

    WITH target_runs AS (
      SELECT DISTINCT ON (r.id)
        r.id, r.session_id, r.status AS prev_status,
        COALESCE(c.project_id, p_req.id) AS project_id,
        COALESCE(p_chat.old_scope, p_req.old_scope) AS old_scope,
        COALESCE(p_chat.bot, p_req.bot) AS target_bot_id
      FROM public.runs r
      LEFT JOIN _pm_chat c ON c.thread_ref = r.session_id
      LEFT JOIN _pm_project p_chat ON p_chat.id = c.project_id
      LEFT JOIN _pm_project p_req
        ON c.project_id IS NULL AND pg_input_is_valid(r.request, 'jsonb')
       AND (
         (jsonb_typeof(r.request::jsonb -> 'conversation') = 'object'
           AND r.request::jsonb -> 'conversation' ->> 'kind' = 'group'
           AND ('group:' || COALESCE(r.request::jsonb -> 'conversation' ->> 'channelRef', '')) = p_req.old_scope)
         OR r.request::jsonb -> 'actor' ->> 'externalId' = 'system:' || p_req.old_scope
       )
      WHERE r.tenant_id = t_id AND r.status IN ('pending', 'running') AND (c.project_id IS NOT NULL OR p_req.id IS NOT NULL)
      ORDER BY r.id, (c.project_id IS NOT NULL) DESC, COALESCE(c.project_id, p_req.id) ASC
    ),
    canceled AS (
      UPDATE public.runs r
      SET
        status = 'failed',
        result = jsonb_build_object('status', 'failed', 'sessionId', r.session_id, 'reason', 'Project migrated to Bot during deploy; please retry.')::text,
        lease_token = NULL, lease_expires_at = NULL, worker_id = NULL, finished_at = now_ms
      FROM target_runs tr
      WHERE r.tenant_id = t_id AND r.id = tr.id
      RETURNING r.id, r.session_id, tr.prev_status, tr.project_id, tr.old_scope, tr.target_bot_id
    )
    INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
    SELECT
      t_id, now_ms, 'system', 'project.migration.run_canceled', x.id,
      COALESCE('persona:' || x.target_bot_id, x.old_scope), 'failed',
      jsonb_build_object('sessionRef', x.session_id, 'previousStatus', x.prev_status, 'projectId', x.project_id, 'targetBotId', x.target_bot_id)::text
    FROM canceled x;

    WITH target_approvals AS (
      SELECT DISTINCT ON (a.id)
        a.id,
        a.json ->> 'sessionId' AS session_id,
        COALESCE(c.project_id, p.id) AS project_id,
        COALESCE(p_chat.old_scope, p.old_scope) AS old_scope,
        COALESCE(p_chat.bot, p.bot) AS target_bot_id
      FROM public.approvals a
      LEFT JOIN _pm_chat c
        ON c.session_id = a.json ->> 'sessionId'
        OR c.thread_ref = a.json -> 'request' -> 'conversation' ->> 'threadRef'
      LEFT JOIN _pm_project p_chat ON p_chat.id = c.project_id
      LEFT JOIN _pm_project p
        ON c.project_id IS NULL
       AND (
         (jsonb_typeof(a.json -> 'request' -> 'conversation') = 'object'
           AND a.json -> 'request' -> 'conversation' ->> 'kind' = 'group'
           AND ('group:' || COALESCE(a.json -> 'request' -> 'conversation' ->> 'channelRef', '')) = p.old_scope)
         OR a.json -> 'request' -> 'actor' ->> 'externalId' = 'system:' || p.old_scope
         OR a.json ->> 'homeChannel' IN (p.old_scope, 'web-project-' || p.id)
         OR (jsonb_typeof(a.json -> 'request' -> 'origin' -> 'destination') = 'object'
           AND (a.json -> 'request' -> 'origin' -> 'destination' ->> 'audienceScopeId' = p.old_scope
             OR a.json -> 'request' -> 'origin' -> 'destination' -> 'project' ->> 'id' = p.id))
         OR (jsonb_typeof(a.json -> 'screenedOutput') = 'object'
           AND a.json -> 'screenedOutput' ->> 'sourceScopeId' = p.old_scope)
       )
      WHERE a.tenant_id = t_id AND (c.project_id IS NOT NULL OR p.id IS NOT NULL)
      ORDER BY a.id, (c.project_id IS NOT NULL) DESC, COALESCE(c.project_id, p.id) ASC
    ),
    deleted AS (
      DELETE FROM public.approvals a
      USING target_approvals ta
      WHERE a.tenant_id = t_id AND a.id = ta.id
      RETURNING a.id, ta.session_id, ta.project_id, ta.old_scope, ta.target_bot_id
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT
        t_id, now_ms, 'system', 'project.migration.approval_expired', d.id,
        COALESCE('persona:' || d.target_bot_id, d.old_scope), 'expired',
        jsonb_build_object('sessionId', d.session_id, 'projectId', d.project_id, 'targetBotId', d.target_bot_id)::text
      FROM deleted d
      RETURNING 1
    )
    SELECT COALESCE(array_agg(d.id), ARRAY[]::text[]) INTO v_expired_approval_ids FROM deleted d;

    IF cardinality(v_expired_approval_ids) > 0 THEN
      v_mutated := array_append(v_mutated, 'approvals');
    END IF;

    UPDATE public.deliveries d
    SET
      expired_at = now_ms,
      failed_reason = CASE WHEN (d.destination ->> 'commandApprovalId') = ANY(v_expired_approval_ids)
        THEN 'project_migrated_approval_expired' ELSE 'project_migrated_skipped' END,
      claim_expires_at = NULL
    WHERE d.tenant_id = t_id AND d.delivered_at IS NULL AND d.expired_at IS NULL AND d.failed_reason IS NULL
      AND (
        (cardinality(v_expired_approval_ids) > 0 AND (d.destination ->> 'commandApprovalId') = ANY(v_expired_approval_ids))
        OR (d.provenance IS NOT NULL AND EXISTS (SELECT 1 FROM _pm_project p WHERE p.bot IS NULL AND p.old_scope = d.provenance ->> 'sourceScopeId'))
      );

    WITH delivery_targets AS (
      SELECT DISTINCT ON (d.id)
        d.id,
        CASE WHEN p_d.id IS NOT NULL THEN
          pg_temp._pm_dest(
            t_id,
            d.destination,
            p_d.old_scope,
            p_d.bot,
            p_d.channel,
            CASE WHEN d.destination ->> 'type' = 'web' THEN COALESCE(
              CASE WHEN p_d.bot IS NOT NULL AND c_d.root_ref IS NOT NULL THEN 'group:' || c_d.root_ref END,
              (SELECT s_np.scope_id FROM public.sessions s_np
               WHERE s_np.tenant_id = t_id AND s_np.thread_ref = d.destination ->> 'target'
                 AND s_np.scope_id LIKE 'group:%' AND s_np.scope_id NOT LIKE 'group:web-project-%'
                 AND NOT EXISTS (SELECT 1 FROM _pm_chat c_any WHERE c_any.session_id = s_np.id)
               LIMIT 1)
            ) END
          )
        ELSE d.destination END AS new_dest,
        CASE WHEN p_p.id IS NOT NULL THEN jsonb_set(d.provenance, '{sourceScopeId}', to_jsonb(COALESCE('group:' || c_p.root_ref, 'persona:' || p_p.bot)), false) ELSE d.provenance END AS new_prov
      FROM public.deliveries d
      LEFT JOIN _pm_project p_d
        ON p_d.old_scope = d.destination ->> 'audienceScopeId'
        OR (jsonb_typeof(d.destination -> 'project') = 'object' AND p_d.id = d.destination -> 'project' ->> 'id')
      LEFT JOIN _pm_chat c_d
        ON p_d.id IS NOT NULL AND c_d.project_id = p_d.id AND c_d.is_web
       AND d.destination ->> 'type' = 'web' AND c_d.thread_ref = d.destination ->> 'target'
      LEFT JOIN _pm_project p_p ON d.provenance IS NOT NULL AND p_p.old_scope = d.provenance ->> 'sourceScopeId' AND p_p.bot IS NOT NULL
      LEFT JOIN _pm_chat c_p
        ON p_p.id IS NOT NULL AND c_p.project_id = p_p.id AND c_p.is_web
       AND (c_p.session_id = d.provenance ->> 'sourceSessionId' OR c_p.thread_ref = d.provenance ->> 'sourceThreadRef')
      WHERE d.tenant_id = t_id AND d.delivered_at IS NULL AND d.expired_at IS NULL AND d.failed_reason IS NULL
        AND (p_d.id IS NOT NULL OR p_p.id IS NOT NULL)
      ORDER BY d.id, (p_d.old_scope = d.destination ->> 'audienceScopeId') DESC NULLS LAST, (c_p.session_id = d.provenance ->> 'sourceSessionId') DESC NULLS LAST
    )
    UPDATE public.deliveries d
    SET destination = dt.new_dest, provenance = dt.new_prov
    FROM delivery_targets dt
    WHERE d.tenant_id = t_id AND d.id = dt.id;

    UPDATE public.pinned_sessions ps
    SET scope_id = 'persona:' || p.bot,
        pinned_by = CASE WHEN ps.pinned_by = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE ps.pinned_by END
    FROM _pm_project p
    WHERE ps.tenant_id = t_id AND ps.scope_id = p.old_scope AND p.bot IS NOT NULL;

    SELECT string_agg(p.id, ', ' ORDER BY p.id) INTO v_conflict
    FROM _pm_project p
    WHERE p.bot IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.memory_facts ex WHERE ex.tenant_id = t_id AND ex.scope_id = 'persona:' || p.bot);
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'project migration memory_facts collision for tenant % projects %', t_id, v_conflict;
    END IF;

    IF to_regclass('public.memory_fact_vectors') IS NOT NULL THEN
      EXECUTE $pm_q$
        DELETE FROM public.memory_fact_vectors v USING _pm_project p
        WHERE v.tenant_id = $1 AND v.scope_id = p.old_scope
          AND (p.bot IS NULL
            OR NOT EXISTS (SELECT 1 FROM public.memory_facts mf WHERE mf.tenant_id = $1 AND mf.id = v.fact_id AND mf.deleted_at IS NULL))
      $pm_q$ USING t_id;

      EXECUTE $pm_q$
        UPDATE public.memory_fact_vectors v SET scope_id = 'persona:' || p.bot
        FROM _pm_project p
        WHERE v.tenant_id = $1 AND v.scope_id = p.old_scope AND p.bot IS NOT NULL
      $pm_q$ USING t_id;
    END IF;

    UPDATE public.memory_facts mf SET scope_id = 'persona:' || p.bot
    FROM _pm_project p WHERE mf.tenant_id = t_id AND mf.scope_id = p.old_scope AND p.bot IS NOT NULL;

    DELETE FROM public.memory_facts mf USING _pm_project p
    WHERE mf.tenant_id = t_id AND mf.scope_id = p.old_scope AND p.bot IS NULL AND mf.deleted_at IS NOT NULL;

    UPDATE public.memory_facts mf
    SET sources = rewritten.new_sources, source_unknown = mf.source_unknown OR rewritten.dropped_source
    FROM (
      SELECT mf_in.id, EXISTS (SELECT FROM _pm_project p WHERE p.bot IS NULL AND p.old_scope = ANY(mf_in.sources)) AS dropped_source,
        COALESCE((
          SELECT array_agg(val ORDER BY first_ord)
          FROM (
            SELECT CASE WHEN p.id IS NULL THEN u.elem ELSE 'persona:' || p.bot END AS val, min(u.ord) AS first_ord
            FROM unnest(mf_in.sources) WITH ORDINALITY AS u(elem, ord)
            LEFT JOIN _pm_project p ON p.old_scope = u.elem
            WHERE p.id IS NULL OR p.bot IS NOT NULL
            GROUP BY 1
          ) d
        ), ARRAY[]::text[]) AS new_sources
      FROM public.memory_facts mf_in
      WHERE mf_in.tenant_id = t_id AND EXISTS (SELECT 1 FROM _pm_project p WHERE p.old_scope = ANY(mf_in.sources))
    ) rewritten
    WHERE mf.tenant_id = t_id AND mf.id = rewritten.id AND mf.sources IS DISTINCT FROM rewritten.new_sources;

    UPDATE public.memory_facts mf
    SET author = CASE WHEN p.bot IS NOT NULL THEN 'system:persona:' || p.bot ELSE NULL END
    FROM _pm_project p WHERE mf.tenant_id = t_id AND mf.author = 'system:' || p.old_scope;

    UPDATE public.file_artifacts fa
    SET
      owner_scope_id = COALESCE('persona:' || m.own_bot, fa.owner_scope_id),
      created_in_scope = CASE WHEN m.cis_pid IS NULL THEN fa.created_in_scope WHEN m.cis_bot IS NOT NULL THEN 'persona:' || m.cis_bot ELSE NULL END,
      created_by = COALESCE('system:persona:' || m.by_bot, fa.created_by)
    FROM (
      SELECT fa0.id, p_own.bot AS own_bot, p_cis.id AS cis_pid, p_cis.bot AS cis_bot, p_by.bot AS by_bot
      FROM public.file_artifacts fa0
      LEFT JOIN _pm_project p_own ON p_own.old_scope = fa0.owner_scope_id AND p_own.bot IS NOT NULL
      LEFT JOIN _pm_project p_cis ON p_cis.old_scope = fa0.created_in_scope
      LEFT JOIN _pm_project p_by ON 'system:' || p_by.old_scope = fa0.created_by AND p_by.bot IS NOT NULL
      WHERE fa0.tenant_id = t_id AND (p_own.id IS NOT NULL OR p_cis.id IS NOT NULL OR p_by.id IS NOT NULL)
    ) m
    WHERE fa.tenant_id = t_id AND fa.id = m.id;

    UPDATE public.file_uploads fu
    SET
      data = jsonb_set(
        CASE WHEN fu.data ->> 'actorId' = 'system:' || p.old_scope THEN jsonb_set(fu.data, '{actorId}', to_jsonb('system:persona:' || p.bot), false) ELSE fu.data END,
        '{scopeId}', to_jsonb('persona:' || p.bot), false
      ),
      actor_id = CASE WHEN fu.actor_id = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE fu.actor_id END
    FROM _pm_project p
    WHERE fu.tenant_id = t_id AND fu.state IN ('pending', 'completing') AND p.bot IS NOT NULL AND fu.data ->> 'scopeId' = p.old_scope;

    WITH removed AS (
      DELETE FROM public.admin_grants ag USING _pm_project p
      WHERE ag.tenant_id = t_id AND ag.scope_id = p.old_scope
      RETURNING ag.principal_id, ag.scope_id, ag.role, ag.granted_by, ag.created_at, p.id AS project_id, p.bot AS target_bot_id, p.action
    )
    INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
    SELECT
      t_id, now_ms, 'system', 'project.migration.admin_grant_removed', r.principal_id || ':' || r.role,
      COALESCE('persona:' || r.target_bot_id, r.scope_id), 'removed',
      jsonb_build_object('principalId', r.principal_id, 'oldScopeId', r.scope_id, 'role', r.role, 'grantedBy', r.granted_by, 'createdAt', r.created_at, 'projectId', r.project_id, 'targetBotId', r.target_bot_id, 'migrationAction', r.action)::text
    FROM removed r;

    UPDATE public.admin_grants ag SET granted_by = 'system:persona:' || p.bot
    FROM _pm_project p WHERE ag.tenant_id = t_id AND p.bot IS NOT NULL AND ag.granted_by = 'system:' || p.old_scope;

    UPDATE public.team_rooms tr SET scope_id = 'persona:' || p.bot
    FROM _pm_project p
    WHERE tr.tenant_id = t_id AND tr.scope_id = p.old_scope AND p.bot IS NOT NULL;

    SELECT string_agg(p.id, ', ' ORDER BY p.id) INTO v_conflict
    FROM _pm_project p
    WHERE p.bot IS NOT NULL AND (
      EXISTS (SELECT 1 FROM public.environments dest WHERE dest.tenant_id = t_id AND dest.id = 'persona:' || p.bot)
      OR EXISTS (SELECT 1 FROM public.environment_attachments ex WHERE ex.tenant_id = t_id AND ex.scope_id = 'persona:' || p.bot)
    );
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'project migration environment collision for tenant % projects %', t_id, v_conflict;
    END IF;

    INSERT INTO public.environment_attachments (tenant_id, scope_id, environment_id, attached_by, attached_at)
    SELECT t_id, 'persona:' || p.bot, coalesce(a.environment_id, e.id),
      CASE WHEN coalesce(a.attached_by, e.owner_actor_id, 'system:' || p.old_scope) = 'system:' || p.old_scope
        THEN 'system:persona:' || p.bot ELSE coalesce(a.attached_by, e.owner_actor_id) END,
      coalesce(a.attached_at, e.created_at)
    FROM _pm_project p
    LEFT JOIN public.environment_attachments a ON a.tenant_id = t_id AND a.scope_id = p.old_scope
    LEFT JOIN public.environments e ON e.tenant_id = t_id AND e.id = p.old_scope
    WHERE p.bot IS NOT NULL AND (a.scope_id IS NOT NULL OR e.id IS NOT NULL);

    DELETE FROM public.environment_attachments ea USING _pm_project p
    WHERE ea.tenant_id = t_id AND ea.scope_id = p.old_scope;

    UPDATE public.environments e SET owner_actor_id = 'system:persona:' || p.bot, updated_at = now_ms
    FROM _pm_project p WHERE e.tenant_id = t_id AND p.bot IS NOT NULL AND e.owner_actor_id = 'system:' || p.old_scope;

    UPDATE public.process_sessions ps
    SET scope_id = COALESCE(m.new_scope, ps.scope_id), bot_actor = COALESCE(m.new_bot_actor, ps.bot_actor)
    FROM (
      SELECT
        ps0.process_id,
        CASE WHEN p_sc.id IS NOT NULL THEN
          COALESCE((SELECT 'group:' || c.root_ref FROM _pm_chat c WHERE c.project_id = p_sc.id AND c.is_web AND c.thread_ref = ps0.session_ref LIMIT 1), 'persona:' || p_sc.bot)
        END AS new_scope,
        CASE WHEN p_ba.id IS NOT NULL THEN 'system:persona:' || p_ba.bot END AS new_bot_actor
      FROM public.process_sessions ps0
      LEFT JOIN _pm_project p_sc ON p_sc.old_scope = ps0.scope_id AND p_sc.bot IS NOT NULL
      LEFT JOIN _pm_project p_ba ON 'system:' || p_ba.old_scope = ps0.bot_actor AND p_ba.bot IS NOT NULL
      WHERE ps0.tenant_id = t_id AND (p_sc.id IS NOT NULL OR p_ba.id IS NOT NULL)
    ) m
    WHERE ps.tenant_id = t_id AND ps.process_id = m.process_id;

    DELETE FROM public.process_sessions ps USING _pm_project p
    WHERE ps.tenant_id = t_id AND ps.scope_id = p.old_scope AND p.bot IS NULL;

    v_changed := false;
    SELECT string_agg(p.id || ':' || s.id, ', ' ORDER BY p.id, s.id) INTO v_conflict
    FROM public.skills s
    JOIN _pm_project p ON p.bot IS NOT NULL AND s.json->>'scopeId' IN (p.old_scope, 'persona:' || p.bot)
    WHERE s.tenant_id = t_id AND (
      s.json->>'scopeId' = 'persona:' || p.bot
      OR (s.json->>'status' IS DISTINCT FROM 'archived' AND EXISTS (
        SELECT 1 FROM public.skills ex
        WHERE ex.tenant_id = t_id AND ex.id <> s.id AND ex.json->>'scopeId' = p.old_scope
          AND ex.json->>'status' IS DISTINCT FROM 'archived'
          AND ex.json->'manifest'->>'name' = s.json->'manifest'->>'name'
      ))
    );
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'project migration skill collision for tenant % (%)', t_id, v_conflict;
    END IF;

    WITH rewritten AS (
      SELECT
        s.id,
        s.json
        || CASE WHEN p_scope.bot IS NOT NULL THEN jsonb_build_object('scopeId', 'persona:' || p_scope.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_cb.bot IS NOT NULL THEN jsonb_build_object('createdBy', 'system:persona:' || p_cb.bot) ELSE '{}'::jsonb END
        || CASE
             WHEN p_scope.bot IS NOT NULL AND jsonb_typeof(s.json->'approvals') = 'array'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.json->'approvals') a(val) JOIN _pm_project ap ON 'system:' || ap.old_scope = a.val AND ap.bot IS NOT NULL)
             THEN jsonb_build_object(
               'approvals',
               (
                 SELECT COALESCE(jsonb_agg(COALESCE('system:persona:' || ap.bot, a.val) ORDER BY a.ord), '[]'::jsonb)
                 FROM jsonb_array_elements_text(s.json->'approvals') WITH ORDINALITY AS a(val, ord)
                 LEFT JOIN _pm_project ap ON 'system:' || ap.old_scope = a.val AND ap.bot IS NOT NULL
               )
             )
             ELSE '{}'::jsonb
           END AS next_json
      FROM public.skills s
      LEFT JOIN _pm_project p_scope ON p_scope.old_scope = s.json->>'scopeId' AND p_scope.bot IS NOT NULL
      LEFT JOIN _pm_project p_cb ON 'system:' || p_cb.old_scope = s.json->>'createdBy' AND p_cb.bot IS NOT NULL
      WHERE s.tenant_id = t_id AND (p_scope.id IS NOT NULL OR p_cb.id IS NOT NULL)
    )
    UPDATE public.skills s SET json = r.next_json FROM rewritten r
    WHERE s.tenant_id = t_id AND s.id = r.id AND s.json IS DISTINCT FROM r.next_json;
    IF FOUND THEN v_changed := true; END IF;

    DELETE FROM public.skills s USING _pm_project p
    WHERE s.tenant_id = t_id AND p.action = 'skip' AND s.json->>'scopeId' = p.old_scope AND s.json->>'status' = 'archived';
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'skills'); END IF;

    WITH rewritten AS (
      SELECT
        sp.id,
        sp.json
        || CASE WHEN p_scope.bot IS NOT NULL THEN jsonb_build_object('targetScopeId', 'persona:' || p_scope.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_cb.bot IS NOT NULL THEN jsonb_build_object('createdBy', 'system:persona:' || p_cb.bot) ELSE '{}'::jsonb END AS next_json
      FROM public.skill_packs sp
      LEFT JOIN _pm_project p_scope ON p_scope.old_scope = sp.json->>'targetScopeId' AND p_scope.bot IS NOT NULL
      LEFT JOIN _pm_project p_cb ON 'system:' || p_cb.old_scope = sp.json->>'createdBy' AND p_cb.bot IS NOT NULL
      WHERE sp.tenant_id = t_id AND (p_scope.id IS NOT NULL OR p_cb.id IS NOT NULL)
    )
    UPDATE public.skill_packs sp SET json = r.next_json FROM rewritten r
    WHERE sp.tenant_id = t_id AND sp.id = r.id AND sp.json IS DISTINCT FROM r.next_json;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'skill_packs'); END IF;

    UPDATE public.memory_tidy_profiles m SET id = 'persona:' || p.bot
    FROM _pm_project p
    WHERE m.tenant_id = t_id AND m.id = p.old_scope AND p.bot IS NOT NULL;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'memory_tidy_profiles'); END IF;

    FOREACH v_tbl IN ARRAY ARRAY['loops', 'crons', 'webhooks', 'monitors'] LOOP
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.trigger_actor_converted', rtrim(v_tbl, 's') || ':' || tp.id, tp.new_scope, 'ok',
             jsonb_build_object('projectId', tp.own_pid, 'oldScope', tp.own_old, 'newScope', tp.new_scope, 'previousOwner', tp.raw_owner, 'newOwner', tp.new_owner)::text
      FROM _pm_trig_plan tp WHERE tp.tbl = v_tbl AND tp.converted;

      IF v_tbl = 'loops' THEN
        UPDATE public.loop_ingress i SET json = jsonb_set(i.json, '{owner}', tp.next_json->'owner')
        FROM _pm_trig_plan tp
        WHERE tp.tbl = 'loops' AND i.tenant_id = t_id AND i.json->>'loopId' = tp.id AND tp.own_pid IS NOT NULL
          AND i.json->>'owner' = tp.orig_json->>'owner' AND i.json->>'owner' <> tp.next_json->>'owner';
        IF FOUND THEN v_mutated := array_append(v_mutated, 'loop_ingress'); END IF;
        INSERT INTO _pm_live_thread
        SELECT tp.own_pid, 'loop:' || tp.id || ':item:' || left(encode(sha256(convert_to(i.id, 'UTF8')), 'hex'), 12), tp.next_json->>'ownerScopeId'
        FROM _pm_trig_plan tp
        JOIN public.loop_items i ON i.tenant_id = t_id AND i.json->>'loopId' = tp.id
        WHERE tp.tbl = 'loops' AND tp.own_pid IS NOT NULL AND tp.orig_json->>'state' IS DISTINCT FROM 'archived'
          AND i.json->>'status' NOT IN ('shipped', 'skipped');
        INSERT INTO _pm_live_thread
        SELECT h.project_id, c.thread_ref, h.scope
        FROM _pm_chat c JOIN _pm_live_thread h
          ON h.project_id = c.project_id
          AND h.thread_ref = split_part(c.thread_ref, ':fire:', 1) || ':item:' || split_part(c.thread_ref, ':item:', -1)
        WHERE strpos(c.thread_ref, ':fire:') > 0 AND strpos(c.thread_ref, ':item:') > 0;
      ELSIF v_tbl = 'monitors' THEN
        INSERT INTO _pm_live_thread
        SELECT tp.own_pid, tp.fallback_ref, tp.next_json->>'ownerScopeId'
        FROM _pm_trig_plan tp
        WHERE tp.tbl = 'monitors' AND tp.own_pid IS NOT NULL AND pg_temp._pm_live_monitor(tp.orig_json, now_ms);
      END IF;

      IF v_tbl = 'crons' THEN
        INSERT INTO public.acl_grants (tenant_id, owner_scope_id, path, grantee_scope_id, permission, granted_by)
        SELECT DISTINCT ON (dest.scope, ag.path, ag.grantee_scope_id, ag.permission)
          t_id, dest.scope, ag.path, ag.grantee_scope_id, ag.permission,
          CASE WHEN ag.granted_by = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE ag.granted_by END
        FROM public.acl_grants ag
        JOIN _pm_project p ON p.old_scope = ag.owner_scope_id AND p.bot IS NOT NULL
        LEFT JOIN _pm_trig_plan tp ON tp.tbl = 'crons' AND tp.own_pid = p.id AND ag.path = 'cron:' || tp.id
        CROSS JOIN LATERAL (SELECT coalesce(tp.next_json->>'ownerScopeId', 'persona:' || p.bot) AS scope) dest
        WHERE ag.tenant_id = t_id AND ag.grantee_scope_id <> p.old_scope AND ag.grantee_scope_id <> dest.scope
        ORDER BY dest.scope, ag.path, ag.grantee_scope_id, ag.permission, p.id
        ON CONFLICT (tenant_id, owner_scope_id, path, grantee_scope_id, permission) DO NOTHING;

        DELETE FROM public.acl_grants ag USING _pm_project p
        WHERE ag.tenant_id = t_id AND ag.owner_scope_id = p.old_scope;

        INSERT INTO public.acl_grants (tenant_id, owner_scope_id, path, grantee_scope_id, permission, granted_by)
        SELECT DISTINCT ON (ag.owner_scope_id, ag.path, eg.grantee, ag.permission)
          t_id, ag.owner_scope_id, ag.path, eg.grantee, ag.permission, ag.granted_by
        FROM public.acl_grants ag JOIN _pm_project x ON x.old_scope = ag.grantee_scope_id AND x.bot IS NOT NULL
        JOIN _pm_audience eg ON eg.project_id = x.id
        WHERE ag.tenant_id = t_id AND ag.owner_scope_id <> eg.grantee
        ORDER BY ag.owner_scope_id, ag.path, eg.grantee, ag.permission, eg.project_id
        ON CONFLICT (tenant_id, owner_scope_id, path, grantee_scope_id, permission) DO NOTHING;

        DELETE FROM public.acl_grants ag USING _pm_project p
        WHERE ag.tenant_id = t_id AND ag.grantee_scope_id = p.old_scope;

        UPDATE public.acl_grants ag SET granted_by = 'system:persona:' || p.bot
        FROM _pm_project p WHERE ag.tenant_id = t_id AND p.bot IS NOT NULL AND ag.granted_by = 'system:' || p.old_scope;
      END IF;

      EXECUTE format(
        $upd$UPDATE public.%1$I t SET json = tp.next_json FROM _pm_trig_plan tp WHERE tp.tbl = $2 AND t.tenant_id = $1 AND t.id = tp.id AND t.json IS DISTINCT FROM tp.next_json$upd$,
        v_tbl
      ) USING t_id, v_tbl;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows > 0 THEN v_mutated := array_append(v_mutated, v_tbl); END IF;
    END LOOP;

    INSERT INTO _pm_live_thread
    SELECT DISTINCT c.project_id, c.thread_ref, h.scope
    FROM _pm_chat c JOIN _pm_live_thread h ON h.project_id = c.project_id AND h.thread_ref = c.root_ref
    WHERE NOT c.is_web AND c.thread_ref <> c.root_ref;

    SELECT string_agg(DISTINCT h.project_id, ', ' ORDER BY h.project_id) INTO v_conflict
    FROM _pm_live_thread h LEFT JOIN _pm_chat c USING (thread_ref)
    WHERE split_part(h.scope, ':', 1) NOT IN ('channel', 'group')
      OR (c.is_web AND h.scope <> 'group:' || c.root_ref)
      OR c.project_id <> h.project_id
      OR h.thread_ref IN (SELECT thread_ref FROM _pm_live_thread GROUP BY thread_ref HAVING min(scope) <> max(scope));
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'Rehome or finish open Loop items and active Monitors before migrating (tenant/project): %/%', t_id, v_conflict;
    END IF;

    WITH homes AS (
      SELECT c.session_id, c.project_id, COALESCE(h.scope, 'group:' || c.root_ref) AS scope, coalesce(p.pinned_bot, p.bot) AS bot
      FROM _pm_chat c JOIN _pm_project p ON p.id = c.project_id
      LEFT JOIN (SELECT DISTINCT project_id, thread_ref, scope FROM _pm_live_thread) h USING (project_id, thread_ref)
      WHERE NOT c.is_web
    )
    UPDATE public.sessions s
    SET scope_id = h.scope, type = split_part(h.scope, ':', 1),
        persona_id = coalesce(s.persona_id, h.bot)
    FROM homes h WHERE s.tenant_id = t_id AND s.id = h.session_id;

    WITH rewritten AS (
      SELECT
        d.id,
        CASE WHEN p_cis.id IS NOT NULL AND p_cis.action = 'skip' THEN d.json - 'createdInScope' ELSE d.json END
        || CASE WHEN p_own.id IS NOT NULL THEN jsonb_build_object('ownerScopeId', 'persona:' || p_own.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_cb.id IS NOT NULL THEN jsonb_build_object('createdBy', 'system:persona:' || p_cb.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_cis.id IS NOT NULL AND p_cis.bot IS NOT NULL THEN jsonb_build_object('createdInScope', 'persona:' || p_cis.bot) ELSE '{}'::jsonb END
        || CASE
             WHEN jsonb_typeof(d.json->'defaultAudience') = 'object' AND (p_src.id IS NOT NULL OR chk.has_proj_grantee) THEN
               jsonb_build_object(
                 'defaultAudience',
                 (d.json->'defaultAudience')
                 || CASE
                      WHEN p_src.id IS NOT NULL AND p_src.bot IS NOT NULL THEN jsonb_build_object('sourceScopeId', 'persona:' || p_src.bot)
                      WHEN p_src.id IS NOT NULL AND p_src.action = 'skip' THEN jsonb_build_object('sourceScopeId', COALESCE('persona:' || p_own.bot, d.json->>'ownerScopeId'))
                      ELSE '{}'::jsonb
                    END
                 || CASE
                      WHEN chk.has_proj_grantee THEN
                        jsonb_build_object(
                          'granteeScopeIds',
                          (
                            SELECT COALESCE(jsonb_agg(scope_val ORDER BY first_ord), '[]'::jsonb)
                            FROM (
                              SELECT
                                CASE WHEN gp.id IS NULL THEN elem.val ELSE exp.scope_val END AS scope_val,
                                MIN(elem.ord * 100000 + COALESCE(exp.sub_ord, 0)) AS first_ord
                              FROM jsonb_array_elements_text(d.json->'defaultAudience'->'granteeScopeIds') WITH ORDINALITY AS elem(val, ord)
                              LEFT JOIN _pm_project gp ON gp.old_scope = elem.val
                              LEFT JOIN LATERAL (
                                SELECT u.scope_val, row_number() OVER (ORDER BY u.grp, u.scope_val) AS sub_ord
                                FROM (
                                  SELECT 0 AS grp, 'personal:' || gp.owner_id::text AS scope_val WHERE gp.id IS NOT NULL AND gp.owner_active AND gp.owner_id IS NOT NULL
                                  UNION ALL
                                  SELECT 1 AS grp, 'personal:' || m.user_id::text AS scope_val FROM _pm_member m WHERE gp.id IS NOT NULL AND m.project_id = gp.id
                                  UNION ALL
                                  SELECT 2 AS grp, 'channel:' || gp.channel AS scope_val WHERE gp.id IS NOT NULL AND gp.channel IS NOT NULL
                                ) u
                              ) exp ON gp.id IS NOT NULL
                              WHERE (CASE WHEN gp.id IS NULL THEN elem.val ELSE exp.scope_val END) IS NOT NULL
                              GROUP BY 1
                            ) deduped
                          )
                        )
                      ELSE '{}'::jsonb
                    END
               )
             ELSE '{}'::jsonb
           END AS next_json
      FROM public.deployments d
      LEFT JOIN _pm_project p_own ON p_own.old_scope = d.json->>'ownerScopeId' AND p_own.bot IS NOT NULL
      LEFT JOIN _pm_project p_cb ON 'system:' || p_cb.old_scope = d.json->>'createdBy' AND p_cb.bot IS NOT NULL
      LEFT JOIN _pm_project p_cis ON p_cis.old_scope = d.json->>'createdInScope'
      LEFT JOIN _pm_project p_src ON jsonb_typeof(d.json->'defaultAudience') = 'object' AND p_src.old_scope = d.json->'defaultAudience'->>'sourceScopeId'
      CROSS JOIN LATERAL (
        SELECT (
          jsonb_typeof(d.json->'defaultAudience') = 'object'
          AND jsonb_typeof(d.json->'defaultAudience'->'granteeScopeIds') = 'array'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.json->'defaultAudience'->'granteeScopeIds') g(val) JOIN _pm_project gp ON gp.old_scope = g.val)
        ) AS has_proj_grantee
      ) chk
      WHERE d.tenant_id = t_id AND (p_own.id IS NOT NULL OR p_cb.id IS NOT NULL OR p_cis.id IS NOT NULL OR p_src.id IS NOT NULL OR chk.has_proj_grantee)
    )
    UPDATE public.deployments d SET json = r.next_json FROM rewritten r
    WHERE d.tenant_id = t_id AND d.id = r.id AND d.json IS DISTINCT FROM r.next_json;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'deployments'); END IF;

    v_changed := false;
    WITH rewritten AS (
      SELECT
        kg.id,
        kg.json
        || CASE WHEN p_aud.bot IS NOT NULL THEN jsonb_build_object('audienceScopeId', 'persona:' || p_aud.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_used.bot IS NOT NULL THEN jsonb_build_object('usedBy', 'system:persona:' || p_used.bot) ELSE '{}'::jsonb END AS next_json
      FROM public.keychain_grants kg
      LEFT JOIN _pm_project p_aud ON p_aud.old_scope = kg.json->>'audienceScopeId' AND p_aud.bot IS NOT NULL
      LEFT JOIN _pm_project p_used ON 'system:' || p_used.old_scope = kg.json->>'usedBy' AND p_used.bot IS NOT NULL
      WHERE kg.tenant_id = t_id AND (p_aud.id IS NOT NULL OR p_used.id IS NOT NULL)
    )
    UPDATE public.keychain_grants kg SET json = r.next_json FROM rewritten r
    WHERE kg.tenant_id = t_id AND kg.id = r.id AND kg.json IS DISTINCT FROM r.next_json;
    IF FOUND THEN v_changed := true; END IF;

    DELETE FROM public.keychain_grants kg USING _pm_project p
    WHERE kg.tenant_id = t_id AND p.action = 'skip' AND kg.json->>'audienceScopeId' = p.old_scope AND kg.json->>'status' IS DISTINCT FROM 'active';
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'keychain_grants'); END IF;

    v_changed := false;
    WITH del_skip AS (
      DELETE FROM public.keychain_asks ka USING _pm_project p
      WHERE ka.tenant_id = t_id AND p.action = 'skip'
        AND (
          ka.json->>'requesterScopeId' = p.old_scope
          OR ka.json->>'requesterId' = 'system:' || p.old_scope
          OR (jsonb_typeof(ka.json->'requesterDestination') = 'object' AND ka.json->'requesterDestination'->>'audienceScopeId' = p.old_scope)
        )
      RETURNING p.id AS project_id, (ka.json->>'status' = 'pending') AS was_pending
    ),
    logged_skip AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.keychain_asks_expired', 'keychain_asks', 'org', 'ok',
             jsonb_build_object('projectId', d.project_id, 'expiredCount', count(*))::text
      FROM del_skip d WHERE d.was_pending GROUP BY d.project_id
    )
    SELECT count(*) INTO v_rows FROM del_skip;
    IF v_rows > 0 THEN v_changed := true; END IF;

    WITH asks AS (
      SELECT
        ka.id, ka.json AS orig_json,
        COALESCE(p_scope.id, p_req.id, p_dest.id) AS project_id,
        COALESCE('persona:' || COALESCE(p_scope.bot, p_req.bot, p_dest.bot), 'org') AS scope_label,
        p_scope.bot AS scope_bot, p_req.bot AS req_bot,
        p_dest.id AS dest_pid, p_dest.old_scope AS dest_old, p_dest.bot AS dest_bot, p_dest.action AS dest_action, p_dest.channel AS dest_channel,
        CASE WHEN jsonb_typeof(ka.json->'requesterDestination') = 'object' THEN ka.json->'requesterDestination' END AS dest,
        NULLIF(split_part(COALESCE(ka.json->'requesterDestination'->>'target', ''), ':', 1), '') AS dest_head,
        (p_scope.id IS NOT NULL OR p_req.id IS NOT NULL OR (p_dest.id IS NOT NULL AND ka.json->'requesterDestination'->>'audienceScopeId' = p_dest.old_scope)) AS proj_scoped,
        chat.root_ref AS web_root
      FROM public.keychain_asks ka
      LEFT JOIN _pm_project p_scope ON p_scope.old_scope = ka.json->>'requesterScopeId' AND p_scope.bot IS NOT NULL
      LEFT JOIN _pm_project p_req ON 'system:' || p_req.old_scope = ka.json->>'requesterId' AND p_req.bot IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT p.* FROM _pm_project p
        WHERE jsonb_typeof(ka.json->'requesterDestination') = 'object'
          AND (ka.json->'requesterDestination'->>'audienceScopeId' = p.old_scope OR ka.json->'requesterDestination'->'project'->>'id' = p.id)
        ORDER BY (ka.json->'requesterDestination'->>'audienceScopeId' = p.old_scope) DESC, p.id
        LIMIT 1
      ) p_dest ON true
      LEFT JOIN LATERAL (
        SELECT c.root_ref FROM _pm_chat c
        WHERE p_dest.id IS NOT NULL AND c.project_id = p_dest.id AND c.is_web
          AND ka.json->'requesterDestination'->>'type' = 'web' AND c.thread_ref = ka.json->'requesterDestination'->>'target'
        LIMIT 1
      ) chat ON true
      WHERE ka.tenant_id = t_id AND (p_scope.id IS NOT NULL OR p_req.id IS NOT NULL OR p_dest.id IS NOT NULL)
    ),
    computed AS (
      SELECT
        a.id, a.project_id, a.scope_label, (a.proj_scoped AND a.orig_json->>'status' = 'pending') AS expire_pending,
        a.orig_json
        || CASE WHEN a.scope_bot IS NOT NULL THEN jsonb_build_object('requesterScopeId', 'persona:' || a.scope_bot) ELSE '{}'::jsonb END
        || CASE WHEN a.req_bot IS NOT NULL THEN jsonb_build_object('requesterId', 'system:persona:' || a.req_bot) ELSE '{}'::jsonb END
        || CASE
             WHEN a.proj_scoped AND a.orig_json->>'status' = 'pending' THEN
               jsonb_build_object('status', 'expired', 'resolvedAt', now_ms, 'notifiedAt', now_ms, 'note', 'Project migrated to Bot during deploy; please request access again.')
             WHEN a.proj_scoped AND NOT (a.orig_json ? 'notifiedAt') THEN
               jsonb_build_object('notifiedAt', now_ms)
             ELSE '{}'::jsonb
           END
        || CASE
             WHEN a.dest_pid IS NOT NULL AND a.dest IS NOT NULL THEN
               jsonb_build_object(
                 'requesterDestination', pg_temp._pm_dest(t_id, a.dest, a.dest_old, a.dest_bot, a.dest_channel, 'group:' || a.web_root)
               )
             ELSE '{}'::jsonb
           END AS next_json
      FROM asks a
    ),
    updated AS (
      UPDATE public.keychain_asks ka SET json = c.next_json FROM computed c
      WHERE ka.tenant_id = t_id AND ka.id = c.id AND ka.json IS DISTINCT FROM c.next_json
      RETURNING c.project_id, c.scope_label, c.expire_pending
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.keychain_asks_expired', 'keychain_asks', u.scope_label, 'ok',
             jsonb_build_object('projectId', u.project_id, 'expiredCount', count(*))::text
      FROM updated u WHERE u.expire_pending GROUP BY u.project_id, u.scope_label
    )
    SELECT count(*) INTO v_rows FROM updated;
    IF v_rows > 0 THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'keychain_asks'); END IF;

    v_changed := false;
    WITH expired AS (
      DELETE FROM public.secret_drops sd
      USING (
        SELECT DISTINCT ON (s.id) s.id, p.id AS project_id, COALESCE('persona:' || p.bot, 'org') AS scope_label
        FROM public.secret_drops s
        JOIN _pm_project p
          ON s.json->>'audienceScopeId' = p.old_scope
          OR s.json->>'requestedBy' = 'system:' || p.old_scope
          OR (jsonb_typeof(s.json->'destination') = 'object' AND s.json->'destination'->>'audienceScopeId' = p.old_scope)
        WHERE s.tenant_id = t_id
        ORDER BY s.id, (s.json->>'audienceScopeId' = p.old_scope) DESC, p.id
      ) doomed
      WHERE sd.tenant_id = t_id AND sd.id = doomed.id
      RETURNING doomed.project_id, doomed.scope_label
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.secret_drops_expired', 'secret_drops', e.scope_label, 'ok',
             jsonb_build_object('projectId', e.project_id, 'expiredCount', count(*))::text
      FROM expired e GROUP BY e.project_id, e.scope_label
    )
    SELECT count(*) INTO v_rows FROM expired;
    IF v_rows > 0 THEN v_changed := true; END IF;

    UPDATE public.secret_drops sd SET json = jsonb_set(sd.json, '{destination}', (sd.json->'destination') - 'project')
    WHERE sd.tenant_id = t_id AND jsonb_typeof(sd.json->'destination') = 'object' AND sd.json->'destination'->'project'->>'id' IN (SELECT id FROM _pm_project);
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'secret_drops'); END IF;

    v_changed := false;
    WITH rewritten AS (
      SELECT
        sr.id,
        sr.json
        || CASE WHEN p_own.bot IS NOT NULL THEN jsonb_build_object('ownerScopeId', 'persona:' || p_own.bot) ELSE '{}'::jsonb END
        || CASE WHEN p_cb.bot IS NOT NULL THEN jsonb_build_object('createdBy', 'system:persona:' || p_cb.bot) ELSE '{}'::jsonb END AS next_json
      FROM public.sandbox_resources sr
      LEFT JOIN _pm_project p_own ON p_own.old_scope = sr.json->>'ownerScopeId' AND p_own.bot IS NOT NULL
      LEFT JOIN _pm_project p_cb ON 'system:' || p_cb.old_scope = sr.json->>'createdBy' AND p_cb.bot IS NOT NULL
      WHERE sr.tenant_id = t_id AND (p_own.id IS NOT NULL OR p_cb.id IS NOT NULL)
    )
    UPDATE public.sandbox_resources sr SET json = r.next_json FROM rewritten r
    WHERE sr.tenant_id = t_id AND sr.id = r.id AND sr.json IS DISTINCT FROM r.next_json;
    IF FOUND THEN v_changed := true; END IF;

    DELETE FROM public.sandbox_resources sr USING _pm_project p
    WHERE sr.tenant_id = t_id AND p.action = 'skip' AND sr.json->>'ownerScopeId' = p.old_scope
      AND sr.json->>'state' = 'retired' AND NOT COALESCE((sr.json->>'cleanupPending')::boolean, false) AND sr.json->>'error' IS NULL;
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'sandbox_resources'); END IF;

    SELECT string_agg(DISTINCT p.id, ', ' ORDER BY p.id) INTO v_conflict
    FROM public.memory_registry mr
    CROSS JOIN LATERAL jsonb_array_elements(mr.json->'bindings') WITH ORDINALITY AS elem(b, ord)
    JOIN _pm_project p ON p.bot IS NOT NULL AND elem.b->>'scope' IN (p.old_scope, 'persona:' || p.bot)
    WHERE mr.tenant_id = t_id AND mr.id = 'org' AND jsonb_typeof(mr.json->'bindings') = 'array'
      AND (
        elem.b->>'scope' = 'persona:' || p.bot
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(mr.json->'bindings') WITH ORDINALITY AS ex(b, ord)
          WHERE ex.ord <> elem.ord AND ex.b->>'brain' = elem.b->>'brain' AND ex.b->>'scope' = p.old_scope
        )
      );
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'project migration memory_registry binding collision for tenant % projects %', t_id, v_conflict;
    END IF;

    WITH rebuilt AS (
      SELECT
        mr.id,
        COALESCE(
          jsonb_agg(
            CASE WHEN p.id IS NULL THEN elem.b ELSE jsonb_set(elem.b, '{scope}', to_jsonb('persona:' || p.bot)) END
            ORDER BY elem.ord
          ) FILTER (WHERE p.id IS NULL OR p.bot IS NOT NULL),
          '[]'::jsonb
        ) AS next_bindings
      FROM public.memory_registry mr
      CROSS JOIN LATERAL jsonb_array_elements(mr.json->'bindings') WITH ORDINALITY AS elem(b, ord)
      LEFT JOIN _pm_project p ON p.old_scope = elem.b->>'scope'
      WHERE mr.tenant_id = t_id AND mr.id = 'org' AND jsonb_typeof(mr.json->'bindings') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(mr.json->'bindings') chk(b) JOIN _pm_project pm ON pm.old_scope = chk.b->>'scope')
      GROUP BY mr.id
    )
    UPDATE public.memory_registry mr SET json = jsonb_set(mr.json, '{bindings}', rb.next_bindings) FROM rebuilt rb
    WHERE mr.tenant_id = t_id AND mr.id = rb.id AND mr.json->'bindings' IS DISTINCT FROM rb.next_bindings;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'memory_registry'); END IF;

    WITH rewritten AS (
      SELECT
        ff.id,
        COALESCE(
          (
            SELECT jsonb_agg(to_jsonb(scope_val) ORDER BY scope_val)
            FROM (
              SELECT DISTINCT CASE WHEN p.id IS NULL THEN s.val WHEN p.bot IS NOT NULL THEN 'persona:' || p.bot END AS scope_val
              FROM jsonb_array_elements_text(ff.json->'enabledScopes') s(val)
              LEFT JOIN _pm_project p ON p.old_scope = s.val
            ) d
            WHERE scope_val IS NOT NULL
          ),
          '[]'::jsonb
        ) AS next_scopes
      FROM public.feature_flags ff
      WHERE ff.tenant_id = t_id AND jsonb_typeof(ff.json->'enabledScopes') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(ff.json->'enabledScopes') s(val) JOIN _pm_project p ON p.old_scope = s.val)
    )
    UPDATE public.feature_flags ff SET json = jsonb_set(ff.json, '{enabledScopes}', r.next_scopes) FROM rewritten r
    WHERE ff.tenant_id = t_id AND ff.id = r.id AND ff.json->'enabledScopes' IS DISTINCT FROM r.next_scopes;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'feature_flags'); END IF;

    UPDATE public.connector_clients cc
    SET
      id = 'persona:' || m.bot || '|' || m.provider,
      json = cc.json
        || jsonb_build_object('scopeId', 'persona:' || m.bot)
        || CASE WHEN cc.json->>'updatedBy' = 'system:' || m.old_scope THEN jsonb_build_object('updatedBy', 'system:persona:' || m.bot) ELSE '{}'::jsonb END
    FROM (
      SELECT DISTINCT ON (cc0.id)
        cc0.id AS old_id, p.old_scope, p.bot,
        COALESCE(NULLIF(CASE WHEN strpos(cc0.id, '|') > 0 THEN substr(cc0.id, strpos(cc0.id, '|') + 1) ELSE '' END, ''), NULLIF(cc0.json->>'provider', '')) AS provider
      FROM public.connector_clients cc0
      JOIN _pm_project p ON (strpos(cc0.id, '|') > 0 AND split_part(cc0.id, '|', 1) = p.old_scope) OR cc0.json->>'scopeId' = p.old_scope
      WHERE cc0.tenant_id = t_id AND p.bot IS NOT NULL
      ORDER BY cc0.id, (strpos(cc0.id, '|') > 0 AND split_part(cc0.id, '|', 1) = p.old_scope) DESC, p.id
    ) m
    WHERE cc.tenant_id = t_id AND cc.id = m.old_id;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'connector_clients'); END IF;

    FOREACH v_tbl IN ARRAY ARRAY[
      'command_policies', 'security_postures', 'sharing_postures', 'egress_policies', 'approval_grant_modes',
      'sandbox_defaults', 'base_model_configs', 'external_slack_participants_flag', 'channel_header_pin_flag',
      'org_ambient_flag', 'interactive_fast_mode_flag', 'individual_model_auth_flag', 'webui_model_configs',
      'ack_emoji', 'slack_emoji_catalog', 'branding_configs', 'activity_seeds_configs',
      'browse_max_steps_configs', 'spend_limit_configs', 'deployment_identity'
    ] LOOP
      v_clones := 0;
      IF v_tbl = ANY(ARRAY['command_policies', 'security_postures', 'sharing_postures', 'egress_policies', 'approval_grant_modes']) THEN
        EXECUTE format(
          $chk$
          SELECT format('target=%%s existing_conflict=%%s multi_project_conflict=%%s', target_id, has_existing_conflict, has_multi_conflict)
          FROM (
            SELECT
              'group:' || c.root_ref AS target_id,
              bool_or(ex.id IS NOT NULL AND (ex.json - 'scopeId') IS DISTINCT FROM (t.json - 'scopeId')) AS has_existing_conflict,
              (count(DISTINCT (t.json - 'scopeId')) > 1) AS has_multi_conflict
            FROM public.%1$I t
            JOIN _pm_project p ON p.old_scope = t.id
            JOIN _pm_chat c ON c.project_id = p.id AND c.is_web
            LEFT JOIN public.%1$I ex ON ex.tenant_id = $1 AND ex.id = 'group:' || c.root_ref
            WHERE t.tenant_id = $1 AND p.action <> 'skip'
            GROUP BY c.root_ref
          ) s
          WHERE has_existing_conflict OR has_multi_conflict
          ORDER BY target_id
          LIMIT 1
          $chk$,
          v_tbl
        ) INTO v_conflict USING t_id;
        IF v_conflict IS NOT NULL THEN
          RAISE EXCEPTION 'project migration policy snapshot conflict in % for tenant % (%)', v_tbl, t_id, v_conflict;
        END IF;

        EXECUTE format(
          $snap$
          INSERT INTO public.%1$I (tenant_id, id, json)
          SELECT DISTINCT ON (c.root_ref) $1, 'group:' || c.root_ref, jsonb_set(t.json, '{scopeId}', to_jsonb('group:' || c.root_ref))
          FROM public.%1$I t
          JOIN _pm_project p ON p.old_scope = t.id
          JOIN _pm_chat c ON c.project_id = p.id AND c.is_web
          WHERE t.tenant_id = $1 AND p.action <> 'skip'
          ORDER BY c.root_ref, p.id
          ON CONFLICT (tenant_id, id) DO NOTHING
          $snap$,
          v_tbl
        ) USING t_id;
        GET DIAGNOSTICS v_clones = ROW_COUNT;
      END IF;

      EXECUTE format(
        $cfg$
        UPDATE public.%1$I t
        SET
          id = 'persona:' || p.bot,
          json = CASE WHEN t.json ? 'scopeId' THEN jsonb_set(t.json, '{scopeId}', to_jsonb('persona:' || p.bot)) ELSE t.json END
        FROM _pm_project p
        WHERE t.tenant_id = $1 AND t.id = p.old_scope AND p.bot IS NOT NULL
        $cfg$,
        v_tbl
      ) USING t_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;

      EXECUTE format(
        $del$DELETE FROM public.%1$I t USING _pm_project p WHERE t.tenant_id = $1 AND t.id = p.old_scope AND p.bot IS NULL$del$,
        v_tbl
      ) USING t_id;
      GET DIAGNOSTICS v_del = ROW_COUNT;

      IF v_clones > 0 OR v_rows > 0 OR v_del > 0 THEN
        v_mutated := array_append(v_mutated, v_tbl);
      END IF;
    END LOOP;

    INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
    SELECT t_id, now_ms, 'system', CASE action WHEN 'skip' THEN 'project.migration.skipped_empty_orphaned' ELSE 'project.migration.created' END,
      id, old_scope, bot FROM _pm_project;
    INSERT INTO public.project_bot_map(tenant_id, project_id, bot_id, action)
    SELECT t_id, id, bot, action FROM _pm_project;
    DELETE FROM public.projects s USING _pm_project x WHERE s.tenant_id = t_id AND s.id = x.id;
    IF FOUND THEN v_mutated := array_append(v_mutated, 'projects'); END IF;
    INSERT INTO public.durable_map_versions(tenant_id, tbl, v)
    SELECT DISTINCT t_id, tbl, 1 FROM unnest(v_mutated) tbl ORDER BY tbl
    ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
  END LOOP;
  PERFORM set_config('qm.tenant_id', coalesce(previous_tenant, ''), true);
  DROP FUNCTION pg_temp._pm_dest(uuid,jsonb,text,text,text,text);
  DROP FUNCTION pg_temp._pm_home(uuid,jsonb,text,text,text);
  DROP FUNCTION pg_temp._pm_in_channel(text,text[]);
  DROP FUNCTION pg_temp._pm_in_project(text,text[]);
  DROP FUNCTION pg_temp._pm_actor_keys(text,text);
  DROP FUNCTION pg_temp._pm_live_monitor(jsonb,bigint);
  DROP FUNCTION pg_temp._pm_strings(jsonb);
  DROP FUNCTION pg_temp._pm_fold(text);
  DROP FUNCTION pg_temp._pm_live_invite(jsonb,bigint);
  DROP TABLE _pm_trig_plan, _pm_web_roster, _pm_seed, _pm_inactive, _pm_audience, _pm_member, _pm_channel_member, _pm_dm_pairs, _pm_identity, _pm_alias, _pm_chat, _pm_live_thread, _pm_project;
END
$migration$;

CREATE FUNCTION public.qm_refuse_project_write() RETURNS trigger LANGUAGE plpgsql AS $fence$
BEGIN
  RAISE EXCEPTION 'Projects moved to Bots; stop the old writer and upgrade it' USING ERRCODE = '55000';
END
$fence$;

CREATE TRIGGER projects_read_only BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.projects
FOR EACH STATEMENT EXECUTE FUNCTION public.qm_refuse_project_write();
