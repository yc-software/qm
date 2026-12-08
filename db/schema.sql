SET LOCAL statement_timeout = 0;
SET LOCAL lock_timeout = 0;
SET LOCAL idle_in_transaction_session_timeout = 0;
SET LOCAL client_encoding = 'UTF8';
SET LOCAL standard_conforming_strings = on;
SET LOCAL check_function_bodies = false;
SET LOCAL xmloption = content;
SET LOCAL client_min_messages = warning;
SET LOCAL row_security = off;

CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TYPE public.item_kind AS ENUM (
    'UserMessage',
    'SteeringMessage',
    'AgentMessage',
    'Reasoning',
    'ToolCall',
    'ToolResult',
    'Elicitation',
    'ElicitationResponse',
    'Wake',
    'Error',
    'ContextCompaction',
    'Retraction',
    'Stop',
    'RuntimeChange'
);

CREATE TYPE public.wake_cause AS ENUM (
    'cron',
    'webhook',
    'child_done',
    'system'
);

CREATE FUNCTION public.acl_grants_bump_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
      BEGIN
        INSERT INTO acl_grants_version(only_row, v) VALUES (TRUE, 1)
        ON CONFLICT (tenant_id, only_row) DO UPDATE SET v = acl_grants_version.v + 1;
        RETURN NULL;
      END
      $$;

CREATE FUNCTION public.claim_ack_emoji() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM ack_emoji WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_ack_emoji_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'ack_emoji'::text FROM ack_emoji WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_activity_seeds_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM activity_seeds_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_activity_seeds_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'activity_seeds_configs'::text FROM activity_seeds_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_apns_devices() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM apns_devices WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_apns_devices_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'apns_devices'::text FROM apns_devices WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_apns_devices_tenants_by_principalid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'apns_devices'::text FROM apns_devices
                WHERE lower(json->>'principalId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_app_pins() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM app_pins WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_app_pins_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'app_pins'::text FROM app_pins WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approval_grant_modes() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM approval_grant_modes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_approval_grant_modes_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approval_grant_modes'::text FROM approval_grant_modes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approval_grants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM approval_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_approval_grants_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approval_grants'::text FROM approval_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approval_grants_tenants_by_actorid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approval_grants'::text FROM approval_grants
                WHERE lower(json->>'actorId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approvals() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM approvals WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_approvals_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approvals'::text FROM approvals WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approvals_tenants_by_cardto(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approvals'::text FROM approvals
                WHERE lower(json->>'cardTo') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_approvals_tenants_by_sessionid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'approvals'::text FROM approvals
                WHERE lower(json->>'sessionId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_auto_pilot_reviews() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM auto_pilot_reviews WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_auto_pilot_reviews_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'auto_pilot_reviews'::text FROM auto_pilot_reviews WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_available_runs(now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT r.tenant_id, r.id FROM runs r WHERE r.status='pending' AND r.retry_after <= $1 AND r.tenant_id IN (SELECT qm_serving_tenants())
         AND NOT EXISTS (
           SELECT 1 FROM runs blocked WHERE blocked.tenant_id=r.tenant_id AND blocked.session_id=r.session_id
             AND (blocked.status='running' OR (blocked.status='pending' AND blocked.retry_after > $1))
         ) LIMIT 1 $_$;

CREATE FUNCTION public.claim_aws_deploy_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM aws_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_aws_deploy_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'aws_deploy_bodies'::text FROM aws_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_aws_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM aws_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_aws_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'aws_sandbox_bodies'::text FROM aws_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_base_model_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM base_model_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_base_model_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'base_model_configs'::text FROM base_model_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_branding_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM branding_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_branding_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'branding_configs'::text FROM branding_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_browse_max_steps_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM browse_max_steps_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_browse_max_steps_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'browse_max_steps_configs'::text FROM browse_max_steps_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_browser_sessions() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM browser_sessions WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_browser_sessions_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'browser_sessions'::text FROM browser_sessions WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_channel_header_pin_flag() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM channel_header_pin_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_channel_header_pin_flag_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'channel_header_pin_flag'::text FROM channel_header_pin_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_command_policies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM command_policies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_command_policies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'command_policies'::text FROM command_policies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_composio_returns() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM composio_returns WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_composio_returns_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'composio_returns'::text FROM composio_returns WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_connector_clients() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM connector_clients WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_connector_clients_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'connector_clients'::text FROM connector_clients WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_consent_links() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM consent_links WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_consent_links_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'consent_links'::text FROM consent_links WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_context_requests() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM context_requests WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_context_requests_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'context_requests'::text FROM context_requests WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_crons() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM crons WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_crons_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'crons'::text FROM crons WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_crons_tenants_by_ownerscopeid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'crons'::text FROM crons
                WHERE lower(json->>'ownerScopeId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_crons_tenants_by_sharedfrom(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'crons'::text FROM crons
                WHERE lower(json->>'sharedFrom') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_custom_model_providers() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM custom_model_providers WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_custom_model_providers_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'custom_model_providers'::text FROM custom_model_providers WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deactivated_principals() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deactivated_principals WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deactivated_principals_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deactivated_principals'::text FROM deactivated_principals WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deliveries(text, bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT pg_advisory_xact_lock(hashtext('deliveries:claim:' || $1));
          UPDATE deliveries SET claim_expires_at = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT + $2
            WHERE (tenant_id, id) IN (
              SELECT tenant_id, id FROM deliveries d
               WHERE delivered_at IS NULL AND expired_at IS NULL AND NOT shadow
  AND (claim_expires_at IS NULL OR claim_expires_at <= (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT) AND destination->>'type' = $1 AND d.tenant_id IN (SELECT qm_serving_tenants())
                 AND NOT EXISTS (
                   SELECT 1 FROM deliveries o
                    WHERE o.tenant_id = d.tenant_id AND o.destination->>'type' = $1
                      AND o.destination->>'target' = d.destination->>'target'
                      AND o.delivered_at IS NULL AND o.expired_at IS NULL AND NOT o.shadow
                      AND (o.claim_expires_at > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT OR (o.created_at, o.seq, o.id) < (d.created_at, d.seq, d.id)))
               ORDER BY created_at
               FOR UPDATE SKIP LOCKED)
            RETURNING tenant_id, id::text $_$;

CREATE FUNCTION public.claim_deploy_git_repos() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deploy_git_repos WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deploy_git_repos_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deploy_git_repos'::text FROM deploy_git_repos WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deployment_drafts() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deployment_drafts WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deployment_drafts_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deployment_drafts'::text FROM deployment_drafts WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deployment_identity() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deployment_identity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deployment_identity_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deployment_identity'::text FROM deployment_identity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deployment_thumbnails() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deployment_thumbnails WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deployment_thumbnails_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deployment_thumbnails'::text FROM deployment_thumbnails WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_deployments() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM deployments WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_deployments_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'deployments'::text FROM deployments WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_dirty_spend() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'spend'::text FROM session_spend_dirty ORDER BY tenant_id $$;

CREATE FUNCTION public.claim_do_managed_agents_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM do_managed_agents_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_do_managed_agents_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'do_managed_agents_sandbox_bodies'::text FROM do_managed_agents_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_e2b_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM e2b_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_e2b_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'e2b_sandbox_bodies'::text FROM e2b_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_egress_policies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM egress_policies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_egress_policies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'egress_policies'::text FROM egress_policies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM sessions
        WHERE ephemeral = true AND COALESCE(last_activity, created_at) < $1 AND id > $3
        ORDER BY id LIMIT $2 $_$;

CREATE FUNCTION public.claim_expired_file_uploads(bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH due AS (
             SELECT tenant_id, id FROM file_uploads
             WHERE expires_at <= $1 AND next_attempt_at <= $1 AND state NOT IN ('complete','aborted','failed') AND tenant_id IN (SELECT qm_serving_tenants())
             ORDER BY next_attempt_at, expires_at, id FOR UPDATE SKIP LOCKED LIMIT 100
           ) UPDATE file_uploads SET next_attempt_at=$1+60000 FROM due
             WHERE file_uploads.tenant_id=due.tenant_id AND file_uploads.id=due.id
             RETURNING file_uploads.tenant_id, file_uploads.id $_$;

CREATE FUNCTION public.claim_expired_process_sessions(bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, process_id FROM process_sessions WHERE status = 'running' AND expires_at <= $1 AND tenant_id IN (SELECT qm_serving_tenants())
             ORDER BY expires_at, process_id $_$;

CREATE FUNCTION public.claim_expired_runs(now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM runs WHERE status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1 AND tenant_id IN (SELECT qm_serving_tenants()) $_$;

CREATE FUNCTION public.claim_external_members() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM external_members WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_external_members_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'external_members'::text FROM external_members WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_external_slack_participants_flag() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM external_slack_participants_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_external_slack_participants_flag_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'external_slack_participants_flag'::text FROM external_slack_participants_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_feature_flags() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM feature_flags WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_feature_flags_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'feature_flags'::text FROM feature_flags WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_file_upload(text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM file_uploads WHERE id = $1 $_$;

CREATE FUNCTION public.claim_fly_deploy_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM fly_deploy_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_fly_deploy_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'fly_deploy_configs'::text FROM fly_deploy_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_idempotency() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM idempotency WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_idempotency_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'idempotency'::text FROM idempotency WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_individual_model_auth_flag() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM individual_model_auth_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_individual_model_auth_flag_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'individual_model_auth_flag'::text FROM individual_model_auth_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_interactive_fast_mode_flag() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM interactive_fast_mode_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_interactive_fast_mode_flag_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'interactive_fast_mode_flag'::text FROM interactive_fast_mode_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_keychain_asks() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM keychain_asks WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_keychain_asks_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'keychain_asks'::text FROM keychain_asks WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_keychain_credentials() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM keychain_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_keychain_credentials_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'keychain_credentials'::text FROM keychain_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_keychain_credentials_tenants_by_ownerid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'keychain_credentials'::text FROM keychain_credentials
                WHERE lower(json->>'ownerId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_keychain_grants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM keychain_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_keychain_grants_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'keychain_grants'::text FROM keychain_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_keychain_grants_tenants_by_ownerid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'keychain_grants'::text FROM keychain_grants
                WHERE lower(json->>'ownerId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_live_bot_process_sessions(bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT fill_process_session_bot_actors(); SELECT tenant_id, process_id FROM process_sessions WHERE status = 'running' AND expires_at > $1 AND bot_actor <> '' AND tenant_id IN (SELECT qm_serving_tenants()) $_$;

CREATE FUNCTION public.claim_loop_ingress() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loop_ingress WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loop_ingress_deliveries() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loop_ingress_deliveries WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loop_ingress_deliveries_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_ingress_deliveries'::text FROM loop_ingress_deliveries WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_ingress_deliveries_tenants_by_queuekey(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_ingress_deliveries'::text FROM loop_ingress_deliveries
                WHERE lower(json->>'queueKey') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_ingress_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_ingress'::text FROM loop_ingress WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_ingress_tenants_by_loopid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_ingress'::text FROM loop_ingress
                WHERE lower(json->>'loopId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_items() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loop_items WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loop_items_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_items'::text FROM loop_items WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_items_tenants_by_loopid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_items'::text FROM loop_items
                WHERE lower(json->>'loopId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_outputs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loop_outputs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loop_outputs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_outputs'::text FROM loop_outputs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_outputs_tenants_by_itemid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_outputs'::text FROM loop_outputs
                WHERE lower(json->>'itemId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loop_ship_grants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loop_ship_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loop_ship_grants_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loop_ship_grants'::text FROM loop_ship_grants WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_loops() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM loops WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_loops_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'loops'::text FROM loops WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_mcp_servers() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM mcp_servers WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_mcp_servers_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'mcp_servers'::text FROM mcp_servers WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_memory_registry() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM memory_registry WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_memory_registry_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'memory_registry'::text FROM memory_registry WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_memory_tidy_profiles() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM memory_tidy_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_memory_tidy_profiles_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'memory_tidy_profiles'::text FROM memory_tidy_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_modal_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM modal_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_modal_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'modal_sandbox_bodies'::text FROM modal_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_model_credentials() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM model_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_model_credentials_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'model_credentials'::text FROM model_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_model_registry() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM model_registry WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_model_registry_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'model_registry'::text FROM model_registry WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_monitors() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM monitors WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_monitors_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'monitors'::text FROM monitors WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_monitors_tenants_by_ownerscopeid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'monitors'::text FROM monitors
                WHERE lower(json->>'ownerScopeId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_oauth_flows() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM oauth_flows WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_oauth_flows_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'oauth_flows'::text FROM oauth_flows WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_org_ambient_flag() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM org_ambient_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_org_ambient_flag_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'org_ambient_flag'::text FROM org_ambient_flag WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_pending_returns(lim integer, after_id text, now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM (SELECT * FROM (
           SELECT * FROM runs WHERE status IN ('done','failed') AND returned_at IS NULL
           AND session_id LIKE 'agent:main:subagent:%' AND id > $2
           UNION
           SELECT child.* FROM runs wake JOIN runs child
           ON child.tenant_id = wake.tenant_id AND child.id = substring(wake.idempotency_key FROM length('subagent-return:') + 1)
           WHERE wake.status = 'pending' AND wake.attempts = 0 AND wake.turn_user_seq IS NULL
           AND wake.idempotency_key LIKE 'subagent-return:%'
           AND child.status IN ('done','failed') AND child.session_id LIKE 'agent:main:subagent:%'
           AND child.id > $2
         ) pending) due WHERE retry_after <= $3 AND due.tenant_id IN (SELECT qm_serving_tenants()) ORDER BY id LIMIT $1 $_$;

CREATE FUNCTION public.claim_persona_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'personas'::text FROM personas ORDER BY tenant_id $$;

CREATE FUNCTION public.claim_porter_deploy_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM porter_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_porter_deploy_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'porter_deploy_bodies'::text FROM porter_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_projects() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM projects WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_projects_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'projects'::text FROM projects WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_prompt_snapshots() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM prompt_snapshots WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_prompt_snapshots_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'prompt_snapshots'::text FROM prompt_snapshots WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_pruned_cron_fires(keep_per_cron integer, ended_before bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ DELETE FROM cron_fires cf
              USING (SELECT tenant_id, cron_id, fire_key,
                            ROW_NUMBER() OVER (PARTITION BY tenant_id, cron_id ORDER BY fired_at DESC, fire_key DESC) AS rn
                       FROM cron_fires) ranked
              WHERE cf.tenant_id = ranked.tenant_id AND cf.cron_id = ranked.cron_id AND cf.fire_key = ranked.fire_key
                AND ranked.rn > keep_per_cron
                AND cf.ended_at IS NOT NULL AND cf.ended_at < ended_before
              RETURNING cf.tenant_id, jsonb_build_array(cf.cron_id, cf.fire_key)::text $$;

CREATE FUNCTION public.claim_pruned_signals(before bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ DELETE FROM run_signals WHERE consumed_at IS NOT NULL AND consumed_at < $1 RETURNING tenant_id, id::text $_$;

CREATE FUNCTION public.claim_purged_envelopes(cutoff bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ DELETE FROM llm_prompt_envelopes
        WHERE (tenant_id, hash) IN (SELECT tenant_id, hash FROM llm_prompt_envelopes WHERE created_at < $1
                                     ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)
          AND created_at < $1
        RETURNING tenant_id, hash $_$;

CREATE FUNCTION public.claim_render_app_storage() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_app_storage WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_app_storage_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_app_storage'::text FROM render_app_storage WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_render_deploy_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_deploy_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_deploy_bodies'::text FROM render_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_render_deploy_credentials() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_deploy_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_deploy_credentials_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_deploy_credentials'::text FROM render_deploy_credentials WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_render_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_sandbox_bodies'::text FROM render_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_render_sandbox_cleanup() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_sandbox_cleanup WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_sandbox_cleanup_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_sandbox_cleanup'::text FROM render_sandbox_cleanup WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_render_scratch_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM render_scratch_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_render_scratch_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'render_scratch_bodies'::text FROM render_scratch_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH picked AS (
         SELECT candidate.tenant_id, candidate.id FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (sibling.status='running' OR (sibling.status='pending'
        AND (sibling.retry_after > $3 OR (CASE
    WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE AND (candidate.claim_priority > 0 AND candidate.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
      THEN (sibling.created_at, sibling.seq) < (candidate.created_at, candidate.seq)
    ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=sibling.tenant_id AND ahead.session_id=sibling.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
    ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq) < ((CASE WHEN candidate.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=candidate.tenant_id AND ahead.session_id=candidate.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (candidate.created_at, candidate.seq)
    ) THEN 1 ELSE 0 END), candidate.created_at, candidate.seq) END))))
    OFFSET 0
  ) AND candidate.tenant_id IN (SELECT qm_serving_tenants())
         ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE SKIP LOCKED LIMIT $4
       )
       UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
         attempts=attempts+1, started_at=COALESCE(started_at,$3)
       FROM picked WHERE runs.tenant_id = picked.tenant_id AND runs.id = picked.id RETURNING runs.tenant_id, runs.id $_$;

CREATE FUNCTION public.claim_sandbox_defaults() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sandbox_defaults WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sandbox_defaults_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sandbox_defaults'::text FROM sandbox_defaults WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sandbox_loads() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sandbox_loads WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sandbox_loads_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sandbox_loads'::text FROM sandbox_loads WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sandbox_resource_rollout() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sandbox_resource_rollout WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sandbox_resource_rollout_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sandbox_resource_rollout'::text FROM sandbox_resource_rollout WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sandbox_resources() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sandbox_resources WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sandbox_resources_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sandbox_resources'::text FROM sandbox_resources WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sandbox_routing() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sandbox_routing WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sandbox_routing_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sandbox_routing'::text FROM sandbox_routing WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_secret_drops() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM secret_drops WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_secret_drops_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'secret_drops'::text FROM secret_drops WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_security_postures() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM security_postures WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_security_postures_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'security_postures'::text FROM security_postures WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_session_mailbox() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM session_mailbox WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_session_mailbox_by_wake(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM session_mailbox WHERE lower(json->>'wake') = lower(value) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_session_mailbox_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_mailbox'::text FROM session_mailbox WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_session_mailbox_tenants_by_recipientid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_mailbox'::text FROM session_mailbox
                WHERE lower(json->>'recipientId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_session_mailbox_tenants_by_wake(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_mailbox'::text FROM session_mailbox
                WHERE lower(json->>'wake') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_session_shares() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM session_shares WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_session_shares_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'session_shares'::text FROM session_shares WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sharing_postures() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sharing_postures WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sharing_postures_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sharing_postures'::text FROM sharing_postures WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_signaled_runs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, run_id FROM run_signals WHERE consumed_at IS NULL AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, run_id $$;

CREATE FUNCTION public.claim_skill_bundles() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM skill_bundles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_skill_bundles_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'skill_bundles'::text FROM skill_bundles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_skill_packs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM skill_packs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_skill_packs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'skill_packs'::text FROM skill_packs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_skills() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM skills WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_skills_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'skills'::text FROM skills WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_skills_tenants_by_scopeid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'skills'::text FROM skills
                WHERE lower(json->>'scopeId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_accounts() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_accounts WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_accounts_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_accounts'::text FROM slack_accounts WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_emoji_catalog() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_emoji_catalog WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_emoji_catalog_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_emoji_catalog'::text FROM slack_emoji_catalog WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_installation() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_installation WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_installation_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_installation'::text FROM slack_installation WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_session_status() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_session_status WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_session_status_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_session_status'::text FROM slack_session_status WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_staged_envelopes() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_staged_envelopes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_staged_envelopes_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_staged_envelopes'::text FROM slack_staged_envelopes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_slack_task_acknowledgements() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM slack_task_acknowledgements WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_slack_task_acknowledgements_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'slack_task_acknowledgements'::text FROM slack_task_acknowledgements WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_smolmachines_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM smolmachines_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_smolmachines_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'smolmachines_sandbox_bodies'::text FROM smolmachines_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_soul_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM soul_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_soul_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'soul_configs'::text FROM soul_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_soul_history() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM soul_history WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_soul_history_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'soul_history'::text FROM soul_history WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_spend_limit_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM spend_limit_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_spend_limit_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'spend_limit_configs'::text FROM spend_limit_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_sprites_initialization() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM sprites_initialization WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_sprites_initialization_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'sprites_initialization'::text FROM sprites_initialization WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_stranded_cron_fires(ended bigint, stranded_note text, fired_before bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ UPDATE cron_fires SET status = 'failed', ended_at = ended, note = stranded_note
              WHERE status = 'running' AND fired_at <= fired_before
              RETURNING tenant_id, jsonb_build_array(cron_id, fire_key)::text $$;

CREATE FUNCTION public.claim_suggested_activity_profiles() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM suggested_activity_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_suggested_activity_profiles_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'suggested_activity_profiles'::text FROM suggested_activity_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_superserve_sandbox_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM superserve_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_superserve_sandbox_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'superserve_sandbox_bodies'::text FROM superserve_sandbox_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_swarms() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM swarms WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_swarms_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'swarms'::text FROM swarms WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_swarms_tenants_by_pending(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'swarms'::text FROM swarms
                WHERE lower(json->>'pending') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_terminal_runs(before bigint, after_finished bigint, after_id text, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM runs WHERE status IN ('done','failed') AND finished_at <= $1
         AND (finished_at > $2 OR (finished_at = $2 AND id > $3))
       ORDER BY finished_at, id LIMIT $4 $_$;

CREATE FUNCTION public.claim_todo_profiles() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM todo_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_todo_profiles_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'todo_profiles'::text FROM todo_profiles WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT candidate.tenant_id, candidate.id FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $2
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (sibling.status='running' OR (sibling.status='pending'
        AND (sibling.retry_after > $2 OR (CASE
    WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE AND (candidate.claim_priority > 0 AND candidate.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
      THEN (sibling.created_at, sibling.seq) < (candidate.created_at, candidate.seq)
    ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=sibling.tenant_id AND ahead.session_id=sibling.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
    ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq) < ((CASE WHEN candidate.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=candidate.tenant_id AND ahead.session_id=candidate.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (candidate.created_at, candidate.seq)
    ) THEN 1 ELSE 0 END), candidate.created_at, candidate.seq) END))))
    OFFSET 0
  ) AND candidate.tenant_id IN (SELECT qm_serving_tenants())
         AND candidate.claim_priority=0 AND candidate.created_at <= $1 LIMIT 1 $_$;

CREATE FUNCTION public.claim_web_activity() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM web_activity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_web_activity_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'web_activity'::text FROM web_activity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_web_ui_state() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM web_ui_state WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_web_ui_state_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'web_ui_state'::text FROM web_ui_state WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_webhook_history() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM webhook_history WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_webhook_history_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'webhook_history'::text FROM webhook_history WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_webhooks() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM webhooks WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_webhooks_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'webhooks'::text FROM webhooks WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_webhooks_tenants_by_ownerscopeid(value text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'webhooks'::text FROM webhooks
                WHERE lower(json->>'ownerScopeId') = lower(value) AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.claim_webui_model_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM webui_model_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_webui_model_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'webui_model_configs'::text FROM webui_model_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE FUNCTION public.expire_deliveries(bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ UPDATE deliveries SET expired_at = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
            WHERE (tenant_id, id) IN (SELECT tenant_id, id FROM deliveries WHERE delivered_at IS NULL AND expired_at IS NULL AND NOT shadow
  AND (claim_expires_at IS NULL OR claim_expires_at <= (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT) AND destination->'webTranscript'->>'kind' IS DISTINCT FROM 'slack_reply'
  AND created_at <= (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT - $1 FOR UPDATE SKIP LOCKED)
            RETURNING tenant_id, id::text $_$;

CREATE FUNCTION public.fill_process_session_bot_actors() RETURNS void
    LANGUAGE plpgsql
    AS $$ BEGIN IF to_regclass('runs') IS NOT NULL THEN UPDATE process_sessions p SET bot_actor = CASE WHEN to_jsonb(r) ->> 'bot_limited' = 'true' OR r.request::jsonb ->> 'botActor' = 'true' THEN coalesce(r.request::jsonb -> 'actor' ->> 'id', '') ELSE '' END FROM runs r WHERE r.tenant_id = p.tenant_id AND r.id = p.run_id AND p.status = 'running' AND p.bot_actor IS NULL AND pg_input_is_valid(r.request, 'jsonb') AND p.tenant_id IN (SELECT qm_serving_tenants()); END IF; END $$;

CREATE FUNCTION public.forbid_direct_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
     RAISE EXCEPTION 'DELETE on % is only allowed through its session', TG_TABLE_NAME
       USING ERRCODE = 'integrity_constraint_violation';
   END $$;

CREATE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     RAISE EXCEPTION '% on % is forbidden', TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
   END $$;

CREATE FUNCTION public.invalidate_request_spend() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     INSERT INTO session_spend_dirty(tenant_id, day)
     SELECT DISTINCT tenant, floor(at::numeric / 86400000)::bigint
       FROM (VALUES
         (CASE WHEN TG_OP <> 'INSERT' AND OLD.usage_json IS NOT NULL THEN OLD.tenant_id END,
          CASE WHEN TG_OP <> 'INSERT' AND OLD.usage_json IS NOT NULL THEN OLD.created_at END),
         (CASE WHEN TG_OP <> 'DELETE' AND NEW.usage_json IS NOT NULL THEN NEW.tenant_id END,
          CASE WHEN TG_OP <> 'DELETE' AND NEW.usage_json IS NOT NULL THEN NEW.created_at END)
       ) changed(tenant, at) WHERE at IS NOT NULL
     ON CONFLICT DO NOTHING;
     RETURN NULL;
   END $$;

CREATE FUNCTION public.invalidate_session_spend() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF TG_OP = 'UPDATE' AND ROW(OLD.id, OLD.scope_id, OLD.origin, OLD.thread_ref, OLD.parent_session_id)
          IS NOT DISTINCT FROM ROW(NEW.id, NEW.scope_id, NEW.origin, NEW.thread_ref, NEW.parent_session_id) THEN
       RETURN NULL;
     END IF;
     INSERT INTO session_spend_dirty(tenant_id, session_id)
     SELECT DISTINCT tenant, id FROM (VALUES (OLD.tenant_id, OLD.id), (NEW.tenant_id, NEW.id)) changed(tenant, id)
      WHERE id IS NOT NULL;
     RETURN NULL;
   END $$;

CREATE FUNCTION public.memory_facts_text_hash() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
      BEGIN
        NEW.text_hash := encode(sha256(convert_to(NEW.text, 'UTF8')), 'hex');
        RETURN NEW;
      END $$;

CREATE FUNCTION public.pending_delivery_heads(text[]) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT DISTINCT tenant_id, jsonb_build_array(destination->>'type', destination->>'target')::text
             FROM deliveries
            WHERE delivered_at IS NULL AND expired_at IS NULL AND NOT shadow AND destination->>'type' = ANY($1) AND tenant_id IN (SELECT qm_serving_tenants()) $_$;

CREATE FUNCTION public.qm_app_host_label(settings jsonb, name text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT qm_tenant_handle(settings) || '-' || name
$$;

CREATE FUNCTION public.qm_boot_tenant() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
      SELECT CASE WHEN count(*) = 1 THEN (array_agg(id))[1] END FROM (SELECT id FROM public.tenants LIMIT 2) one
    $$;

CREATE FUNCTION public.qm_bound_external_org(issuer text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  SELECT o.org_id FROM tenant_external_orgs o
    WHERE o.issuer = $1 AND o.tenant = nullif(current_setting('qm.tenant_id', true), '')::uuid
  $_$;

CREATE FUNCTION public.qm_bound_tenant() RETURNS uuid
    LANGUAGE plpgsql STABLE PARALLEL SAFE
    AS $$
DECLARE
  bound text := current_setting('qm.tenant_id', true);
BEGIN
  IF bound IS NULL OR bound = '' THEN
    RAISE insufficient_privilege USING MESSAGE = 'No tenant is bound to this query';
  END IF;
  RETURN bound::uuid;
END $$;

CREATE FUNCTION public.qm_migrate_projects_to_bots(p_tenant_id uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp', 'public'
    AS $_$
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
  handover_admin boolean;
  previous_tenant text := current_setting('qm.tenant_id', true);
BEGIN
  IF to_regclass('public.projects') IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM public.projects WHERE p_tenant_id IS NULL OR tenant_id = p_tenant_id) THEN
    RETURN;
  END IF;

  CREATE TEMP TABLE _pm_seed (
    tenant_id uuid NOT NULL, id text NOT NULL, old_scope text NOT NULL, project jsonb NOT NULL,
    has_assets boolean NOT NULL DEFAULT false, capped boolean NOT NULL DEFAULT false,
    unadopted boolean NOT NULL DEFAULT false, has_live_swarm boolean NOT NULL DEFAULT false,
    remote_recall boolean NOT NULL DEFAULT false, stale_org boolean NOT NULL DEFAULT false, PRIMARY KEY (tenant_id, id)
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_inactive (tenant_id uuid NOT NULL, alias text NOT NULL, PRIMARY KEY (tenant_id, alias)) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_project (
    id text PRIMARY KEY, old_scope text UNIQUE NOT NULL, project jsonb NOT NULL, channel text,
    owner_id uuid, owner_alias text, owner_active boolean, has_assets boolean NOT NULL DEFAULT false,
    pinned_here text, blocked_bot text, candidate text, bot text, chat_bot text, action text NOT NULL DEFAULT 'create',
    member_role text NOT NULL DEFAULT 'write'
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_chat (
    session_id text PRIMARY KEY, thread_ref text NOT NULL, root_ref text NOT NULL,
    project_id text NOT NULL, is_web boolean NOT NULL
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_live_thread (project_id text NOT NULL, thread_ref text NOT NULL, scope text NOT NULL) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_alias (raw text PRIMARY KEY, folded text NOT NULL) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_identity (
    alias_id text PRIMARY KEY, alias text NOT NULL, user_id uuid NOT NULL, active boolean NOT NULL
  ) ON COMMIT DROP;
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
  CREATE TEMP TABLE _pm_tidy_archive (
    cron_id text PRIMARY KEY,
    project_id text NOT NULL,
    bot text,
    old_scope text NOT NULL
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_trig (
    id text PRIMARY KEY,
    orig_json jsonb NOT NULL,
    own_pid text,
    cb_bot text,
    dest_pid text,
    bound_scope text,
    bound_owner text,
    tidy_cron boolean NOT NULL DEFAULT false,
    fallback_ref text
  ) ON COMMIT DROP;
  CREATE TEMP TABLE _pm_trig_out (
    id text PRIMARY KEY,
    next_json jsonb NOT NULL
  ) ON COMMIT DROP;
  CREATE FUNCTION pg_temp._pm_strings(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $strings$
    SELECT CASE WHEN jsonb_typeof(value) = 'array' THEN NOT EXISTS (
      SELECT FROM jsonb_array_elements(value) item WHERE jsonb_typeof(item) <> 'string' OR nullif(btrim(item #>> '{}'), '') IS NULL
    ) ELSE false END
  $strings$;
  CREATE FUNCTION pg_temp._pm_live_invite(member jsonb, at_ms bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $invite$
    SELECT CASE jsonb_typeof(member->'expiresAt') WHEN 'number' THEN (member->>'expiresAt')::numeric > at_ms
      WHEN 'null' THEN member->>'kind' IS NOT DISTINCT FROM 'teammate' ELSE false END
  $invite$;
  CREATE FUNCTION pg_temp._pm_active_grant(g jsonb, at_ms bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $grant$
    SELECT g->>'status' = 'active'
      AND (jsonb_typeof(g->'expiresAt') IS DISTINCT FROM 'number' OR (g->>'expiresAt')::numeric >= at_ms)
      AND NOT (g->>'mode' = 'once' AND g ? 'usedAt')
  $grant$;
  CREATE FUNCTION pg_temp._pm_owned_scopes(t_id uuid, at_ms bigint) RETURNS SETOF text LANGUAGE sql STABLE AS $assets$
    SELECT scope_id FROM public.memory_facts WHERE tenant_id = t_id AND deleted_at IS NULL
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
    UNION ALL SELECT json->>'audienceScopeId' FROM public.keychain_grants WHERE tenant_id = t_id AND pg_temp._pm_active_grant(json, at_ms)
  $assets$;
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

  FOR t_id IN SELECT DISTINCT tenant_id FROM public.projects
    WHERE p_tenant_id IS NULL OR tenant_id = p_tenant_id ORDER BY tenant_id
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
      UNION ALL SELECT json->>'email', CASE WHEN json->>'kind' = 'teammate' AND pg_temp._pm_live_invite(json, now_ms)
        THEN 'teammate' ELSE 'inactive' END FROM public.external_members WHERE tenant_id = t_id
      UNION ALL SELECT principal_id, 'inactive' FROM public.directory_members WHERE tenant_id = t_id AND (type <> 'internal' OR is_bot)
      UNION ALL SELECT slack_id, 'inactive' FROM public.directory_members WHERE tenant_id = t_id AND (type <> 'internal' OR is_bot)
      UNION ALL SELECT id::text, 'inactive' FROM public.users WHERE tenant_id = t_id AND (kind <> 'person' OR offboarded_at IS NOT NULL)
    ), folded AS (
      SELECT CASE WHEN strpos(alias, '@') > 0 THEN lower(btrim(alias)) ELSE btrim(alias) END AS alias, flag FROM raw WHERE alias IS NOT NULL
    ), inactive AS (
      SELECT coalesce(l.user_id::text, f.alias) AS subject FROM folded f
      LEFT JOIN public.user_links l ON l.tenant_id = t_id AND l.alias_id = f.alias GROUP BY 1
      HAVING bool_or(f.flag = 'inactive') OR (bool_or(f.flag = 'sync') AND NOT bool_or(f.flag = 'teammate'))
    )
    INSERT INTO _pm_inactive SELECT t_id, subject FROM inactive
    UNION SELECT t_id, l.alias_id FROM inactive i JOIN public.user_links l ON l.tenant_id = t_id AND l.user_id::text = i.subject;
    WITH scopes(scope) AS (
      SELECT scope_id FROM public.sessions WHERE tenant_id = t_id
      UNION ALL SELECT * FROM pg_temp._pm_owned_scopes(t_id, now_ms)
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
      UNION ALL SELECT scope_id FROM public.environment_attachments WHERE tenant_id = t_id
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
          SELECT FROM _pm_inactive i WHERE i.tenant_id = t_id AND i.alias =
          CASE WHEN strpos(x.project->>'ownerId', '@') > 0 THEN lower(btrim(x.project->>'ownerId')) ELSE btrim(x.project->>'ownerId') END)));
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
    TRUNCATE _pm_web_roster, _pm_tidy_archive, _pm_project, _pm_chat, _pm_live_thread, _pm_alias, _pm_identity, _pm_member, _pm_audience;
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
    SELECT raw, CASE WHEN strpos(raw, '@') > 0 THEN lower(btrim(raw)) ELSE btrim(raw) END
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

    WITH links AS MATERIALIZED (
      SELECT alias_id, user_id FROM public.user_links WHERE tenant_id = t_id
    ), refs AS (
      SELECT alias_id, user_id FROM links
      UNION SELECT u.id::text, u.id FROM public.users u WHERE u.tenant_id = t_id
      UNION SELECT a.raw, l.user_id FROM _pm_alias a JOIN links l ON l.alias_id = a.folded
    )
    INSERT INTO _pm_identity
    SELECT r.alias_id, u.primary_alias, u.id, u.offboarded_at IS NULL AND u.kind = 'person'
      AND NOT starts_with(u.primary_alias, 'system:') AND NOT EXISTS (SELECT FROM _pm_inactive i WHERE i.tenant_id = t_id AND i.alias = u.primary_alias)
    FROM refs r JOIN public.users u ON u.tenant_id = t_id AND u.id = r.user_id;
    IF EXISTS (SELECT FROM _pm_alias a LEFT JOIN _pm_identity i ON i.alias_id = a.raw
      WHERE i.user_id IS NULL OR pg_input_is_valid(i.alias, 'uuid')) THEN
      RAISE EXCEPTION 'Cannot resolve a project principal to a canonical alias';
    END IF;

    UPDATE _pm_project x SET owner_id = i.user_id, owner_alias = i.alias, owner_active = i.active
    FROM _pm_identity i WHERE i.alias_id = x.project->>'ownerId';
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
        SELECT CASE WHEN strpos(raw, '@') > 0 THEN lower(btrim(raw)) ELSE btrim(raw) END AS key, flag FROM signals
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
    INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
    SELECT t_id, now_ms, 'system', 'project.migration.org_id_mismatch', x.id, x.old_scope, x.project->>'orgId'
    FROM _pm_seed x WHERE x.tenant_id = t_id AND x.stale_org;

    UPDATE _pm_project x SET pinned_here = a.persona_id FROM public.persona_access a
    WHERE a.tenant_id = t_id AND a.pinned AND a.grantee_scope_id = x.old_scope;
    UPDATE _pm_project x SET candidate = coalesce(pinned_here, (
      SELECT a.persona_id FROM public.persona_access a
      WHERE a.tenant_id = t_id AND a.pinned AND a.grantee_scope_id = 'channel:' || x.channel
    )) WHERE x.action <> 'skip' AND x.owner_active;
    PERFORM 1 FROM public.personas b WHERE b.tenant_id = t_id
      AND b.id IN (SELECT candidate FROM _pm_project UNION SELECT pinned_here FROM _pm_project)
    ORDER BY b.id FOR UPDATE;

    UPDATE _pm_project x SET candidate = NULL WHERE candidate IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.persona_access a
      WHERE a.tenant_id = t_id AND a.persona_id = x.candidate AND a.role = 'owner'
        AND a.grantee_scope_id = 'personal:' || x.owner_id::text
    );
    WITH targets AS MATERIALIZED (
      SELECT x.*, coalesce(x.pinned_here, x.candidate) AS target FROM _pm_project x
      WHERE x.action <> 'skip' AND (x.candidate IS NOT NULL OR x.pinned_here IS NOT NULL)
    ), cand_bots(persona_id) AS (
      SELECT DISTINCT target FROM targets
    ), bot_assets AS MATERIALIZED (
      SELECT persona_id FROM cand_bots WHERE 'persona:' || persona_id IN (SELECT * FROM pg_temp._pm_owned_scopes(t_id, now_ms))
    ), effective AS MATERIALIZED (
      SELECT a.persona_id, a.grantee_scope_id,
        CASE WHEN starts_with(a.grantee_scope_id, 'team:') THEN 'personal:' || m.user_id::text
             ELSE a.grantee_scope_id END AS grantee,
        CASE WHEN starts_with(a.grantee_scope_id, 'team:') THEN coalesce(m.active, false)
             ELSE true END AS active
      FROM public.persona_access a
      LEFT JOIN public.team_members t
        ON t.tenant_id = t_id AND starts_with(a.grantee_scope_id, 'team:') AND t.team_id = substr(a.grantee_scope_id, 6)
      LEFT JOIN _pm_identity m
        ON m.alias_id = CASE WHEN strpos(t.principal_id, '@') > 0 THEN lower(btrim(t.principal_id)) ELSE btrim(t.principal_id) END
      WHERE a.tenant_id = t_id AND a.persona_id IN (SELECT persona_id FROM cand_bots)
    ), mismatch AS (
      SELECT x.id, x.target, x.target IN (SELECT persona_id FROM bot_assets) AND EXISTS (
        SELECT a.grantee FROM _pm_audience a WHERE a.project_id = x.id
        EXCEPT SELECT e.grantee FROM effective e WHERE e.persona_id = x.target AND e.grantee_scope_id <> x.old_scope AND e.active
      ) AS wider_project, (x.has_assets OR x.target IN (SELECT persona_id FROM bot_assets)) AND EXISTS (
        SELECT e.grantee FROM effective e WHERE e.persona_id = x.candidate AND e.grantee_scope_id <> x.old_scope
        EXCEPT SELECT a.grantee FROM _pm_audience a WHERE a.project_id = x.id
      ) AS wider_bot
      FROM targets x
    )
    UPDATE _pm_project x SET candidate = NULL,
      blocked_bot = CASE WHEN m.wider_project THEN m.target END,
      pinned_here = CASE WHEN NOT m.wider_project THEN x.pinned_here END
    FROM mismatch m WHERE x.id = m.id AND (m.wider_project OR m.wider_bot);
    WITH unsafe AS (
      SELECT DISTINCT x.candidate FROM _pm_project x JOIN _pm_project y ON y.candidate = x.candidate
      JOIN _pm_audience addition ON addition.project_id = y.id
      WHERE x.has_assets AND NOT EXISTS (SELECT FROM _pm_audience original WHERE original.project_id = x.id AND original.grantee = addition.grantee)
    )
    UPDATE _pm_project SET candidate = NULL WHERE candidate IN (SELECT candidate FROM unsafe);
    UPDATE _pm_project x SET candidate = NULL WHERE x.candidate IN (
      SELECT q.candidate FROM _pm_project q JOIN _pm_audience a ON a.project_id = q.id
      WHERE EXISTS (SELECT FROM public.audit_log h WHERE h.tenant_id = t_id AND h.detail = q.candidate
        AND h.action IN ('project.migration.merged', 'project.migration.created'))
        AND NOT EXISTS (SELECT FROM public.persona_access prior
          WHERE prior.tenant_id = t_id AND prior.persona_id = q.candidate AND prior.grantee_scope_id = a.grantee)
    );

    UPDATE _pm_project SET action = 'merge', bot = candidate WHERE candidate IS NOT NULL;
    UPDATE _pm_project x SET bot = CASE WHEN EXISTS (
      SELECT FROM public.personas b WHERE b.tenant_id = t_id AND b.id = x.id
    ) THEN encode(sha256(convert_to(t_id::text || ':project-bot:' || x.id, 'UTF8')), 'hex')::char(32)::uuid::text ELSE x.id END
    WHERE action = 'create';
    UPDATE _pm_project SET chat_bot = coalesce(pinned_here, bot) WHERE action <> 'skip';
    UPDATE _pm_project x SET member_role = 'read'
    WHERE action = 'merge' AND EXISTS (
      SELECT FROM public.keychain_grants k
      WHERE k.tenant_id = t_id AND pg_temp._pm_active_grant(k.json, now_ms)
        AND (k.json->>'audienceScopeId' = 'persona:' || x.bot OR EXISTS (
          SELECT FROM _pm_project other WHERE other.bot = x.bot AND other.old_scope = k.json->>'audienceScopeId'
        ))
    );

    FOR target_project IN SELECT x.*, concat_ws(E'\n\n---\n\n', nullif(btrim(s.json->>'content'), ''), nullif(btrim(cp.orders), '')) AS instructions
      FROM _pm_project x LEFT JOIN public.soul_configs s ON s.tenant_id = t_id AND s.id = x.old_scope
      LEFT JOIN public.channel_policy cp ON cp.tenant_id = t_id AND cp.org_id = x.project->>'orgId' AND cp.container = 'web-project-' || x.id
      WHERE x.action <> 'skip' ORDER BY x.id
    LOOP
      IF target_project.action = 'create' THEN
        INSERT INTO public.personas(tenant_id, id, name, instructions, icon, created_by, created_at, updated_at)
        VALUES (t_id, target_project.bot, coalesce(nullif(btrim(target_project.project->>'name'), ''), 'Untitled project'), target_project.instructions,
          nullif(target_project.project->'icon', 'null'), target_project.owner_id, to_timestamp((target_project.project->>'createdAt')::double precision / 1000),
          to_timestamp((target_project.project->>'updatedAt')::double precision / 1000));
      ELSE
        UPDATE public.personas b SET instructions = concat_ws(E'\n\n---\n\n', nullif(b.instructions, ''), nullif(target_project.instructions, '')),
          icon = coalesce(b.icon, nullif(target_project.project->'icon', 'null')), updated_at = now()
        WHERE b.tenant_id = t_id AND b.id = target_project.bot AND (target_project.instructions <> '' OR (b.icon IS NULL AND nullif(target_project.project->'icon', 'null') IS NOT NULL));
      END IF;
      IF FOUND THEN
        INSERT INTO public.persona_versions(tenant_id, persona_id, version, name, description, instructions, icon, edited_by, edited_at)
        SELECT t_id, b.id, coalesce((SELECT max(v.version) FROM public.persona_versions v WHERE v.tenant_id = t_id AND v.persona_id = b.id), 0) + 1,
          b.name, b.description, b.instructions, b.icon, target_project.owner_id, b.updated_at
        FROM public.personas b WHERE b.tenant_id = t_id AND b.id = target_project.bot;
      END IF;
      IF target_project.action = 'create' THEN
        INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
        VALUES (t_id, target_project.bot, 'personal:' || target_project.owner_id::text, 'owner', target_project.owner_id);
        IF NOT target_project.owner_active AND NOT handover_admin THEN
          INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
          SELECT t_id, target_project.bot, 'personal:' || user_id::text, 'owner', target_project.owner_id FROM _pm_member
          WHERE project_id = target_project.id ORDER BY position, alias LIMIT 1;
          IF FOUND THEN
            INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label)
            VALUES (t_id, now_ms, 'system', 'project.migration.owner_handover_no_admin', target_project.id, 'persona:' || target_project.bot);
          END IF;
        END IF;
      END IF;
      INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
      SELECT t_id, target_project.bot, a.grantee, CASE WHEN starts_with(a.grantee, 'channel:') THEN 'read' ELSE target_project.member_role END, target_project.owner_id
      FROM _pm_audience a WHERE a.project_id = target_project.id ON CONFLICT DO NOTHING;
    END LOOP;

    INSERT INTO public.persona_access(tenant_id, persona_id, grantee_scope_id, role, granted_by)
    SELECT t_id, access.persona_id, audience.grantee, 'read', access.granted_by
    FROM public.persona_access access JOIN _pm_project x ON access.grantee_scope_id = x.old_scope
    JOIN _pm_audience audience ON audience.project_id = x.id
    WHERE access.tenant_id = t_id AND x.action <> 'skip'
      AND access.persona_id IS DISTINCT FROM x.blocked_bot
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

    WITH web_chats AS (
      SELECT c.session_id, c.project_id, c.root_ref
      FROM _pm_chat c
      JOIN _pm_project p ON p.id = c.project_id
      WHERE c.is_web AND p.bot IS NOT NULL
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
     AND id.alias_id = CASE WHEN strpos(btrim(i.author), '@') > 0 THEN lower(btrim(i.author)) ELSE btrim(i.author) END
    ON CONFLICT (project_id, root_ref, alias) DO NOTHING;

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
        ON id.alias_id = CASE WHEN strpos(btrim(pt.principal_id), '@') > 0 THEN lower(btrim(pt.principal_id)) ELSE btrim(pt.principal_id) END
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
      persona_id = CASE WHEN s.persona_id IS NULL OR s.persona_id = p.blocked_bot THEN COALESCE(p.chat_bot, p.bot) ELSE s.persona_id END,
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

    INSERT INTO public.pinned_sessions (tenant_id, scope_id, session_id, pinned_by, pinned_at)
    SELECT t_id, 'persona:' || p.bot, ps.session_id,
      CASE WHEN ps.pinned_by = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE ps.pinned_by END,
      ps.pinned_at
    FROM public.pinned_sessions ps
    JOIN _pm_project p ON p.old_scope = ps.scope_id AND p.bot IS NOT NULL
    WHERE ps.tenant_id = t_id
    ON CONFLICT (tenant_id, scope_id, session_id) DO NOTHING;

    DELETE FROM public.pinned_sessions ps USING _pm_project p
    WHERE ps.tenant_id = t_id AND ps.scope_id = p.old_scope;

    WITH target_live AS (
      SELECT mf.id, mf.scope_id, COALESCE('persona:' || p.bot, mf.scope_id) AS dest_scope,
        mf.text_hash, mf.sources, mf.source_unknown, mf.sensitivity, (p.id IS NULL) AS is_bot_fact
      FROM public.memory_facts mf
      LEFT JOIN _pm_project p ON p.old_scope = mf.scope_id AND p.bot IS NOT NULL
      WHERE mf.tenant_id = t_id AND mf.deleted_at IS NULL
        AND (p.id IS NOT NULL OR EXISTS (SELECT 1 FROM _pm_project pm WHERE pm.action = 'merge' AND pm.bot IS NOT NULL AND 'persona:' || pm.bot = mf.scope_id))
    ),
    winners AS (
      SELECT DISTINCT ON (dest_scope, text_hash) dest_scope, text_hash, id AS winner_id, scope_id AS winner_scope, is_bot_fact
      FROM target_live ORDER BY dest_scope, text_hash, is_bot_fact DESC, id ASC
    ),
    losers AS (
      SELECT tl.id AS loser_id, w.winner_id, tl.sources, tl.source_unknown, tl.sensitivity
      FROM target_live tl JOIN winners w ON w.dest_scope = tl.dest_scope AND w.text_hash = tl.text_hash
      WHERE NOT tl.is_bot_fact AND tl.id <> w.winner_id AND (w.is_bot_fact OR tl.scope_id <> w.winner_scope)
    ),
    winner_agg AS (
      SELECT
        l.winner_id,
        bool_or(l.source_unknown) AS any_unknown,
        max(CASE l.sensitivity WHEN 'restricted' THEN 3 WHEN 'sensitive' THEN 2 WHEN 'ordinary' THEN 0 ELSE 1 END) AS max_sens_rank,
        COALESCE(array_agg(u.elem ORDER BY l.loser_id, u.ord) FILTER (WHERE u.elem IS NOT NULL), ARRAY[]::text[]) AS added_sources
      FROM losers l
      LEFT JOIN LATERAL unnest(l.sources) WITH ORDINALITY AS u(elem, ord) ON true
      GROUP BY l.winner_id
    ),
    updated_winners AS (
      UPDATE public.memory_facts mf
      SET
        sources = COALESCE((
          SELECT array_agg(elem ORDER BY first_ord)
          FROM (SELECT u.elem, min(u.ord) AS first_ord FROM unnest(mf.sources || wa.added_sources) WITH ORDINALITY AS u(elem, ord) GROUP BY u.elem) d
        ), ARRAY[]::text[]),
        source_unknown = mf.source_unknown OR wa.any_unknown,
        sensitivity = (ARRAY['ordinary', 'unknown', 'sensitive', 'restricted'])[
          1 + GREATEST(
            CASE mf.sensitivity WHEN 'restricted' THEN 3 WHEN 'sensitive' THEN 2 WHEN 'ordinary' THEN 0 ELSE 1 END,
            wa.max_sens_rank
          )
        ],
        updated_at = GREATEST(mf.updated_at, now_ms)
      FROM winner_agg wa
      WHERE mf.tenant_id = t_id AND mf.id = wa.winner_id
      RETURNING mf.id
    )
    UPDATE public.memory_facts mf
    SET deleted_at = now_ms, updated_at = now_ms
    FROM losers l WHERE mf.tenant_id = t_id AND mf.id = l.loser_id;

    IF to_regclass('public.memory_fact_vectors') IS NOT NULL THEN
      EXECUTE $pm_q$
        DELETE FROM public.memory_fact_vectors v USING _pm_project p
        WHERE v.tenant_id = $1 AND v.scope_id = p.old_scope
          AND (p.bot IS NULL
            OR NOT EXISTS (SELECT 1 FROM public.memory_facts mf WHERE mf.tenant_id = $1 AND mf.id = v.fact_id AND mf.deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM public.memory_fact_vectors ex WHERE ex.tenant_id = $1 AND ex.scope_id = 'persona:' || p.bot AND ex.model = v.model AND ex.fact_id = v.fact_id))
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

    INSERT INTO public.team_rooms (tenant_id, team_id, scope_id)
    SELECT t_id, tr.team_id, 'persona:' || p.bot
    FROM public.team_rooms tr JOIN _pm_project p ON p.old_scope = tr.scope_id AND p.bot IS NOT NULL
    WHERE tr.tenant_id = t_id
    ON CONFLICT (tenant_id, team_id, scope_id) DO NOTHING;

    DELETE FROM public.team_rooms tr USING _pm_project p
    WHERE tr.tenant_id = t_id AND tr.scope_id = p.old_scope;

    WITH candidates AS (
      SELECT
        ea.scope_id AS old_scope, 'persona:' || p.bot AS new_scope, ea.environment_id,
        CASE WHEN ea.attached_by = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE ea.attached_by END AS attached_by,
        ea.attached_at, p.id AS project_id, p.bot AS target_bot_id,
        row_number() OVER (PARTITION BY 'persona:' || p.bot ORDER BY ea.attached_at DESC, p.id ASC) AS rn
      FROM public.environment_attachments ea
      JOIN _pm_project p ON p.old_scope = ea.scope_id AND p.bot IS NOT NULL
      WHERE ea.tenant_id = t_id
    ),
    inserted AS (
      INSERT INTO public.environment_attachments (tenant_id, scope_id, environment_id, attached_by, attached_at)
      SELECT t_id, c.new_scope, c.environment_id, c.attached_by, c.attached_at
      FROM candidates c WHERE c.rn = 1
      ON CONFLICT (tenant_id, scope_id) DO NOTHING
      RETURNING scope_id, environment_id
    )
    INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
    SELECT
      t_id, now_ms, 'system', 'project.migration.environment_attachment_conflict', c.environment_id, c.new_scope, 'preserved_existing',
      jsonb_build_object('projectId', c.project_id, 'oldScopeId', c.old_scope, 'targetBotId', c.target_bot_id, 'droppedEnvironmentId', c.environment_id, 'preservedEnvironmentId', COALESCE(ex.environment_id, ins.environment_id))::text
    FROM candidates c
    LEFT JOIN public.environment_attachments ex ON ex.tenant_id = t_id AND ex.scope_id = c.new_scope
    LEFT JOIN inserted ins ON ins.scope_id = c.new_scope
    WHERE NOT (c.rn = 1 AND ins.scope_id IS NOT NULL)
      AND c.environment_id IS DISTINCT FROM COALESCE(ex.environment_id, ins.environment_id);

    DELETE FROM public.environment_attachments ea USING _pm_project p
    WHERE ea.tenant_id = t_id AND ea.scope_id = p.old_scope;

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
    WITH candidates AS (
      SELECT
        s.id, s.json, p.id AS project_id, p.old_scope, 'persona:' || p.bot AS new_scope,
        (s.json->>'status' IS DISTINCT FROM 'archived') AS is_active,
        (
          SELECT ex.id FROM public.skills ex
          WHERE ex.tenant_id = t_id AND ex.json->>'scopeId' = 'persona:' || p.bot
            AND ex.json->>'status' IS DISTINCT FROM 'archived'
            AND ex.json->'manifest'->>'name' = s.json->'manifest'->>'name'
          ORDER BY ex.id LIMIT 1
        ) AS existing_id,
        row_number() OVER (
          PARTITION BY p.bot, s.json->'manifest'->>'name', (s.json->>'status' IS DISTINCT FROM 'archived')
          ORDER BY CASE s.json->>'status' WHEN 'published' THEN 0 WHEN 'reviewed' THEN 1 ELSE 2 END, COALESCE((s.json->>'updatedAt')::bigint, 0) DESC, s.id
        ) AS rn,
        first_value(s.id) OVER (
          PARTITION BY p.bot, s.json->'manifest'->>'name', (s.json->>'status' IS DISTINCT FROM 'archived')
          ORDER BY CASE s.json->>'status' WHEN 'published' THEN 0 WHEN 'reviewed' THEN 1 ELSE 2 END, COALESCE((s.json->>'updatedAt')::bigint, 0) DESC, s.id
        ) AS winner_id
      FROM public.skills s
      JOIN _pm_project p ON p.old_scope = s.json->>'scopeId'
      WHERE s.tenant_id = t_id AND p.bot IS NOT NULL
    ),
    resolved AS (
      SELECT
        c.id, c.project_id, c.old_scope, c.new_scope,
        (c.is_active AND (c.existing_id IS NOT NULL OR c.rn > 1)) AS collided,
        COALESCE(c.existing_id, CASE WHEN c.rn > 1 THEN c.winner_id END) AS kept_id,
        c.json->'manifest'->>'name' AS skill_name,
        c.json
        || jsonb_build_object('scopeId', c.new_scope)
        || CASE WHEN c.is_active AND (c.existing_id IS NOT NULL OR c.rn > 1) THEN jsonb_build_object('status', 'archived', 'updatedAt', now_ms) ELSE '{}'::jsonb END
        || CASE
             WHEN jsonb_typeof(c.json->'approvals') = 'array'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.json->'approvals') a(val) JOIN _pm_project ap ON 'system:' || ap.old_scope = a.val AND ap.bot IS NOT NULL)
             THEN jsonb_build_object(
               'approvals',
               (
                 SELECT COALESCE(jsonb_agg(COALESCE('system:persona:' || ap.bot, a.val) ORDER BY a.ord), '[]'::jsonb)
                 FROM jsonb_array_elements_text(c.json->'approvals') WITH ORDINALITY AS a(val, ord)
                 LEFT JOIN _pm_project ap ON 'system:' || ap.old_scope = a.val AND ap.bot IS NOT NULL
               )
             )
             ELSE '{}'::jsonb
           END AS next_json
      FROM candidates c
    ),
    updated AS (
      UPDATE public.skills s SET json = r.next_json FROM resolved r
      WHERE s.tenant_id = t_id AND s.id = r.id AND s.json IS DISTINCT FROM r.next_json
      RETURNING r.id, r.project_id, r.old_scope, r.new_scope, r.collided, r.kept_id, r.skill_name
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.skill_collision_archived', 'skill:' || u.id, u.new_scope, 'ok',
             jsonb_build_object('projectId', u.project_id, 'oldScope', u.old_scope, 'newScope', u.new_scope, 'archivedSkillId', u.id, 'keptSkillId', u.kept_id, 'skillName', u.skill_name)::text
      FROM updated u WHERE u.collided
    )
    SELECT count(*) INTO v_rows FROM updated;
    IF v_rows > 0 THEN v_changed := true; END IF;

    UPDATE public.skills s SET json = s.json || jsonb_build_object('createdBy', 'system:persona:' || p.bot)
    FROM _pm_project p
    WHERE s.tenant_id = t_id AND p.bot IS NOT NULL AND s.json->>'createdBy' = 'system:' || p.old_scope;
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

    v_changed := false;
    WITH ranked AS (
      SELECT
        m.id AS old_scope, m.json, p.id AS project_id, p.action, p.bot,
        EXISTS (SELECT 1 FROM public.memory_tidy_profiles ex WHERE ex.tenant_id = t_id AND p.bot IS NOT NULL AND ex.id = 'persona:' || p.bot) AS bot_has_profile,
        CASE WHEN p.bot IS NOT NULL THEN row_number() OVER (PARTITION BY p.bot ORDER BY p.id) ELSE 0 END AS rn
      FROM public.memory_tidy_profiles m
      JOIN _pm_project p ON p.old_scope = m.id
      WHERE m.tenant_id = t_id
    ),
    inserted AS (
      INSERT INTO public.memory_tidy_profiles (tenant_id, id, json)
      SELECT t_id, 'persona:' || r.bot, r.json FROM ranked r
      WHERE r.bot IS NOT NULL AND NOT r.bot_has_profile AND r.rn = 1
      ON CONFLICT (tenant_id, id) DO NOTHING
      RETURNING id
    ),
    archived_crons AS (
      INSERT INTO _pm_tidy_archive (cron_id, project_id, bot, old_scope)
      SELECT DISTINCT ON (r.json->>'cronId') r.json->>'cronId', r.project_id, r.bot, r.old_scope
      FROM ranked r
      WHERE NULLIF(r.json->>'cronId', '') IS NOT NULL AND (r.action = 'skip' OR r.bot IS NULL OR r.bot_has_profile OR r.rn > 1)
      ORDER BY r.json->>'cronId', r.project_id
      ON CONFLICT (cron_id) DO NOTHING
      RETURNING cron_id
    )
    SELECT count(*) INTO v_rows FROM inserted;
    IF v_rows > 0 THEN v_changed := true; END IF;

    DELETE FROM public.memory_tidy_profiles WHERE tenant_id = t_id AND id IN (SELECT old_scope FROM _pm_project);
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'memory_tidy_profiles'); END IF;

    FOREACH v_tbl IN ARRAY ARRAY['loops', 'crons', 'webhooks', 'monitors'] LOOP
      TRUNCATE _pm_trig, _pm_trig_out;

      EXECUTE format(
        $load$
        INSERT INTO _pm_trig (id, orig_json, own_pid, cb_bot, dest_pid, bound_scope, bound_owner, tidy_cron, fallback_ref)
        SELECT t.id, t.json, p_own.id, p_cb.bot, p_dest.id, %2$s, %3$s, %4$s, %5$s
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
        %6$s
        WHERE t.tenant_id = $1 AND (p_own.id IS NOT NULL OR p_cb.id IS NOT NULL OR p_dest.id IS NOT NULL %7$s)
        $load$,
        v_tbl,
        CASE WHEN v_tbl = 'crons' THEN $f$bl.json->>'ownerScopeId'$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN $f$bl.json->>'owner'$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN '(ta.cron_id IS NOT NULL)' ELSE 'false' END,
        CASE WHEN v_tbl = 'monitors' THEN $f$t.json->>'threadRef'$f$ ELSE 'NULL::text' END,
        CASE WHEN v_tbl = 'crons' THEN
          $j$LEFT JOIN public.loops bl ON bl.tenant_id = $1 AND NULLIF(t.json->>'loopId', '') IS NOT NULL AND bl.id = t.json->>'loopId'
          LEFT JOIN _pm_tidy_archive ta ON ta.cron_id = t.id$j$
        ELSE '' END,
        CASE WHEN v_tbl = 'crons' THEN 'OR ta.cron_id IS NOT NULL' ELSE '' END
      ) USING t_id;

      WITH parsed AS (
        SELECT
          tr.id, tr.orig_json, tr.cb_bot, tr.bound_scope, tr.bound_owner, tr.tidy_cron, tr.fallback_ref,
          po.id AS own_pid, po.old_scope AS own_old, po.bot AS own_bot, 'persona:' || po.bot AS bot_scope,
          pd.id AS dest_pid, pd.old_scope AS dest_old, pd.bot AS dest_bot, pd.action AS dest_action,
          COALESCE(pd.id, po.id) AS eff_pid,
          COALESCE(pd.old_scope, po.old_scope) AS eff_old,
          COALESCE(pd.channel, po.channel) AS eff_chan,
          tr.orig_json->>'owner' AS raw_owner,
          (po.id IS NOT NULL AND tr.orig_json->>'owner' = 'system:' || po.old_scope) AS is_sys,
          CASE WHEN jsonb_typeof(tr.orig_json->'destination') = 'object' THEN tr.orig_json->'destination' END AS dest,
          NULLIF(split_part(COALESCE(tr.orig_json->'destination'->>'target', ''), ':', 1), '') AS dest_head
        FROM _pm_trig tr
        LEFT JOIN _pm_project po ON po.id = tr.own_pid
        LEFT JOIN _pm_project pd ON pd.id = tr.dest_pid
      ),
      homes AS (
        SELECT
          pa.*,
          pg_temp._pm_home(t_id, pa.dest, pa.eff_old, pa.eff_chan, 'group:' || chat.root_ref) AS home_scope
        FROM parsed pa
        LEFT JOIN LATERAL (
          SELECT c.root_ref FROM _pm_chat c
          WHERE pa.eff_pid IS NOT NULL AND c.project_id = pa.eff_pid AND c.is_web
            AND (
              (pa.dest IS NOT NULL AND pa.dest->>'type' = 'web' AND c.thread_ref = pa.dest->>'target')
              OR (pa.dest IS NULL AND pa.own_pid IS NOT NULL AND pa.fallback_ref IS NOT NULL AND c.thread_ref = pa.fallback_ref)
            )
          LIMIT 1
        ) chat ON true
      ),
      routed AS (
        SELECT
          h.id, h.orig_json, h.own_pid, h.own_old, h.raw_owner,
          CASE
            WHEN h.own_pid IS NULL THEN h.orig_json->>'ownerScopeId'
            WHEN h.bound_scope IS NOT NULL THEN h.bound_scope
            WHEN h.is_sys THEN h.bot_scope
            ELSE COALESCE(h.home_scope, h.bot_scope)
          END AS new_scope,
          CASE
            WHEN h.own_pid IS NULL THEN h.raw_owner
            WHEN v_tbl = 'crons' AND NOT h.is_sys THEN h.raw_owner
            WHEN h.bound_owner IS NOT NULL THEN h.bound_owner
            WHEN h.is_sys THEN 'system:' || h.bot_scope
            WHEN h.home_scope IS NOT NULL THEN h.raw_owner
            ELSE 'system:' || h.bot_scope
          END AS new_owner,
          CASE
            WHEN h.own_pid IS NULL OR (v_tbl = 'crons' AND NOT h.is_sys) THEN false
            WHEN h.bound_owner IS NOT NULL THEN (NOT h.is_sys AND h.bound_owner = 'system:' || h.bot_scope)
            ELSE (NOT h.is_sys AND h.home_scope IS NULL)
          END AS converted,
          CASE
            WHEN h.cb_bot IS NOT NULL THEN 'system:persona:' || h.cb_bot
            WHEN h.own_pid IS NOT NULL AND NULLIF(h.orig_json->>'createdBy', '') IS NULL THEN
              CASE WHEN h.is_sys THEN 'system:' || h.bot_scope ELSE h.raw_owner END
            ELSE h.orig_json->>'createdBy'
          END AS new_created_by,
          CASE
            WHEN h.dest IS NULL OR (h.own_pid IS NULL AND h.dest_pid IS NULL) THEN NULL
            WHEN h.dest->>'audienceScopeId' = h.eff_old THEN
              CASE
                WHEN h.home_scope IS NOT NULL THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.home_scope)
                WHEN h.bound_scope IS NOT NULL AND (h.dest_old IS NULL OR h.dest_old = h.own_old) THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.bound_scope)
                WHEN COALESCE(h.dest_bot, h.own_bot) IS NOT NULL AND COALESCE(h.dest_action, 'create') <> 'skip' THEN (h.dest - 'project') || jsonb_build_object('audienceScopeId', 'persona:' || COALESCE(h.dest_bot, h.own_bot))
                ELSE h.dest - ARRAY['project', 'audienceScopeId']
              END
            WHEN h.own_pid IS NOT NULL AND NOT h.is_sys AND h.bound_scope IS NULL AND h.home_scope IS NOT NULL THEN
              (h.dest - 'project') || jsonb_build_object('audienceScopeId', h.home_scope)
            ELSE h.dest - 'project'
          END AS new_dest,
          (h.tidy_cron AND (COALESCE((h.orig_json->>'enabled')::boolean, true) OR NOT COALESCE((h.orig_json->>'archived')::boolean, false))) AS archive_tidy
        FROM homes h
      ),
      staged AS (
        INSERT INTO _pm_trig_out (id, next_json)
        SELECT
          r.id,
          r.orig_json
          || CASE WHEN r.own_pid IS NOT NULL THEN jsonb_build_object('ownerScopeId', r.new_scope, 'owner', r.new_owner, 'createdBy', r.new_created_by) ELSE '{}'::jsonb END
          || CASE WHEN r.own_pid IS NULL AND r.new_created_by IS DISTINCT FROM (r.orig_json->>'createdBy') THEN jsonb_build_object('createdBy', r.new_created_by) ELSE '{}'::jsonb END
          || CASE WHEN r.new_dest IS NOT NULL THEN jsonb_build_object('destination', r.new_dest) ELSE '{}'::jsonb END
          || CASE WHEN r.archive_tidy THEN jsonb_build_object('enabled', false, 'archived', true) ELSE '{}'::jsonb END
        FROM routed r
        RETURNING id
      ),
      logged_conv AS (
        INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
        SELECT t_id, now_ms, 'system', 'project.migration.trigger_actor_converted', rtrim(v_tbl, 's') || ':' || r.id, r.new_scope, 'ok',
               jsonb_build_object('projectId', r.own_pid, 'oldScope', r.own_old, 'newScope', r.new_scope, 'previousOwner', r.raw_owner, 'newOwner', r.new_owner)::text
        FROM routed r WHERE r.converted
      ),
      logged_tidy AS (
        INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
        SELECT t_id, now_ms, 'system', 'project.migration.tidy_cron_archived', 'cron:' || r.id,
               COALESCE(CASE WHEN r.own_pid IS NOT NULL THEN r.new_scope END, 'persona:' || ta.bot, 'org'), 'ok',
               jsonb_build_object('projectId', ta.project_id, 'oldScope', ta.old_scope, 'cronId', r.id)::text
        FROM routed r JOIN _pm_tidy_archive ta ON ta.cron_id = r.id WHERE r.archive_tidy
      )
      SELECT count(*) INTO v_rows FROM staged;

      IF v_tbl = 'loops' THEN
        INSERT INTO _pm_live_thread
        SELECT tr.own_pid, 'loop:' || tr.id || ':item:' || left(encode(sha256(convert_to(i.id, 'UTF8')), 'hex'), 12), o.next_json->>'ownerScopeId'
        FROM _pm_trig tr JOIN _pm_trig_out o USING (id)
        JOIN public.loop_items i ON i.tenant_id = t_id AND i.json->>'loopId' = tr.id
        WHERE tr.own_pid IS NOT NULL AND tr.orig_json->>'state' IS DISTINCT FROM 'archived'
          AND i.json->>'status' NOT IN ('shipped', 'skipped');
        INSERT INTO _pm_live_thread
        SELECT h.project_id, c.thread_ref, h.scope
        FROM _pm_chat c JOIN _pm_live_thread h
          ON h.project_id = c.project_id
          AND h.thread_ref = split_part(c.thread_ref, ':fire:', 1) || ':item:' || split_part(c.thread_ref, ':item:', -1)
        WHERE strpos(c.thread_ref, ':fire:') > 0 AND strpos(c.thread_ref, ':item:') > 0;
      ELSIF v_tbl = 'monitors' THEN
        INSERT INTO _pm_live_thread
        SELECT tr.own_pid, tr.fallback_ref, o.next_json->>'ownerScopeId'
        FROM _pm_trig tr JOIN _pm_trig_out o USING (id)
        WHERE tr.own_pid IS NOT NULL AND tr.orig_json @> '{"enabled":true}';
      END IF;

      IF v_tbl = 'crons' THEN
        INSERT INTO public.acl_grants (tenant_id, owner_scope_id, path, grantee_scope_id, permission, granted_by)
        SELECT DISTINCT ON (dest.scope, ag.path, ag.grantee_scope_id, ag.permission)
          t_id, dest.scope, ag.path, ag.grantee_scope_id, ag.permission,
          CASE WHEN ag.granted_by = 'system:' || p.old_scope THEN 'system:persona:' || p.bot ELSE ag.granted_by END
        FROM public.acl_grants ag
        JOIN _pm_project p ON p.old_scope = ag.owner_scope_id AND p.bot IS NOT NULL
        LEFT JOIN _pm_trig tr ON tr.own_pid = p.id AND ag.path = 'cron:' || tr.id
        LEFT JOIN _pm_trig_out o ON o.id = tr.id
        CROSS JOIN LATERAL (SELECT coalesce(o.next_json->>'ownerScopeId', 'persona:' || p.bot) AS scope) dest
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

      IF v_rows > 0 THEN
        EXECUTE format(
          $upd$UPDATE public.%1$I t SET json = o.next_json FROM _pm_trig_out o WHERE t.tenant_id = $1 AND t.id = o.id AND t.json IS DISTINCT FROM o.next_json$upd$,
          v_tbl
        ) USING t_id;
        IF FOUND THEN v_mutated := array_append(v_mutated, v_tbl); END IF;
      END IF;
    END LOOP;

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
      SELECT c.session_id, COALESCE(h.scope, 'group:' || c.root_ref) AS scope, COALESCE(p.chat_bot, p.bot) AS bot, p.blocked_bot
      FROM _pm_chat c JOIN _pm_project p ON p.id = c.project_id
      LEFT JOIN (SELECT DISTINCT project_id, thread_ref, scope FROM _pm_live_thread) h USING (project_id, thread_ref)
      WHERE NOT c.is_web
    )
    UPDATE public.sessions s
    SET scope_id = h.scope, type = split_part(h.scope, ':', 1),
        persona_id = CASE WHEN s.persona_id IS NULL OR s.persona_id = h.blocked_bot THEN h.bot ELSE s.persona_id END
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

    WITH expanded AS (
      SELECT
        mr.id, elem.ord, elem.b, p.id AS project_id, p.old_scope, (p.id IS NULL) AS was_existing,
        CASE WHEN p.id IS NULL THEN elem.b->>'scope' WHEN p.bot IS NOT NULL THEN 'persona:' || p.bot END AS new_scope,
        CASE WHEN p.id IS NULL THEN elem.b WHEN p.bot IS NOT NULL THEN jsonb_set(elem.b, '{scope}', to_jsonb('persona:' || p.bot)) END AS new_b
      FROM public.memory_registry mr
      CROSS JOIN LATERAL jsonb_array_elements(mr.json->'bindings') WITH ORDINALITY AS elem(b, ord)
      LEFT JOIN _pm_project p ON p.old_scope = elem.b->>'scope'
      WHERE mr.tenant_id = t_id AND mr.id = 'org' AND jsonb_typeof(mr.json->'bindings') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(mr.json->'bindings') chk(b) JOIN _pm_project pm ON pm.old_scope = chk.b->>'scope')
    ),
    ranked AS (
      SELECT e.*, row_number() OVER (PARTITION BY e.id, e.b->>'brain', e.new_scope ORDER BY e.was_existing DESC, e.ord ASC) AS rn
      FROM expanded e WHERE e.new_scope IS NOT NULL
    ),
    rebuilt AS (
      SELECT e.id, COALESCE(jsonb_agg(r.new_b ORDER BY e.ord) FILTER (WHERE r.rn = 1), '[]'::jsonb) AS next_bindings
      FROM expanded e
      LEFT JOIN ranked r ON r.id = e.id AND r.ord = e.ord
      GROUP BY e.id
    ),
    updated AS (
      UPDATE public.memory_registry mr SET json = jsonb_set(mr.json, '{bindings}', rb.next_bindings) FROM rebuilt rb
      WHERE mr.tenant_id = t_id AND mr.id = rb.id AND mr.json->'bindings' IS DISTINCT FROM rb.next_bindings
      RETURNING mr.id
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.memory_binding_deduped',
             'memory_registry:' || COALESCE(r.b->>'id', ''), r.new_scope, 'ok',
             jsonb_build_object('projectId', r.project_id, 'oldScope', r.old_scope, 'newScope', r.new_scope, 'brain', r.b->>'brain', 'droppedBindingId', r.b->>'id')::text
      FROM ranked r WHERE r.rn > 1 AND NOT r.was_existing
    )
    SELECT count(*) INTO v_rows FROM updated;
    IF v_rows > 0 THEN v_mutated := array_append(v_mutated, 'memory_registry'); END IF;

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

    v_changed := false;
    WITH base AS (
      SELECT
        cc.id AS old_id, cc.json, p.id AS project_id, p.old_scope, p.bot,
        COALESCE(NULLIF(CASE WHEN strpos(cc.id, '|') > 0 THEN substr(cc.id, strpos(cc.id, '|') + 1) ELSE '' END, ''), cc.json->>'provider') AS provider
      FROM public.connector_clients cc
      JOIN _pm_project p ON (strpos(cc.id, '|') > 0 AND split_part(cc.id, '|', 1) = p.old_scope) OR cc.json->>'scopeId' = p.old_scope
      WHERE cc.tenant_id = t_id AND p.bot IS NOT NULL
    ),
    ranked AS (
      SELECT
        b.*, 'persona:' || b.bot || '|' || b.provider AS new_id,
        b.json || jsonb_build_object('scopeId', 'persona:' || b.bot)
        || CASE WHEN b.json->>'updatedBy' = 'system:' || b.old_scope THEN jsonb_build_object('updatedBy', 'system:persona:' || b.bot) ELSE '{}'::jsonb END AS next_json,
        EXISTS (SELECT 1 FROM public.connector_clients ex WHERE ex.tenant_id = t_id AND ex.id = 'persona:' || b.bot || '|' || b.provider) AS bot_has_row,
        row_number() OVER (PARTITION BY b.bot, b.provider ORDER BY b.project_id, b.old_id) AS rn
      FROM base b WHERE b.provider IS NOT NULL
    ),
    inserted AS (
      INSERT INTO public.connector_clients (tenant_id, id, json)
      SELECT t_id, r.new_id, r.next_json FROM ranked r WHERE NOT r.bot_has_row AND r.rn = 1
      ON CONFLICT (tenant_id, id) DO NOTHING
      RETURNING id
    ),
    logged AS (
      INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
      SELECT t_id, now_ms, 'system', 'project.migration.config_collision_preserved_bot',
             'connector_clients:' || r.old_id, 'persona:' || r.bot, 'ok',
             jsonb_build_object('table', 'connector_clients', 'projectId', r.project_id, 'oldScope', r.old_scope, 'newScope', 'persona:' || r.bot, 'provider', r.provider)::text
      FROM ranked r WHERE r.bot_has_row OR r.rn > 1
    )
    SELECT count(*) INTO v_rows FROM inserted;
    IF v_rows > 0 THEN v_changed := true; END IF;

    DELETE FROM public.connector_clients cc
    WHERE cc.tenant_id = t_id
      AND ((strpos(cc.id, '|') > 0 AND split_part(cc.id, '|', 1) IN (SELECT old_scope FROM _pm_project)) OR cc.json->>'scopeId' IN (SELECT old_scope FROM _pm_project));
    IF FOUND THEN v_changed := true; END IF;
    IF v_changed THEN v_mutated := array_append(v_mutated, 'connector_clients'); END IF;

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
        WITH ranked AS (
          SELECT
            t.id AS old_scope, t.json, p.id AS project_id, p.bot,
            EXISTS (SELECT 1 FROM public.%1$I ex WHERE ex.tenant_id = $1 AND ex.id = 'persona:' || p.bot) AS bot_has_row,
            row_number() OVER (PARTITION BY p.bot ORDER BY %2$s p.id) AS rn
          FROM public.%1$I t
          JOIN _pm_project p ON p.old_scope = t.id
          WHERE t.tenant_id = $1 AND p.bot IS NOT NULL
        ),
        inserted AS (
          INSERT INTO public.%1$I (tenant_id, id, json)
          SELECT $1, 'persona:' || r.bot, CASE WHEN r.json ? 'scopeId' THEN jsonb_set(r.json, '{scopeId}', to_jsonb('persona:' || r.bot)) ELSE r.json END
          FROM ranked r WHERE NOT r.bot_has_row AND r.rn = 1
          ON CONFLICT (tenant_id, id) DO NOTHING
          RETURNING id
        ),
        logged AS (
          INSERT INTO public.audit_log (tenant_id, at, principal_id, action, resource, scope_label, status, detail)
          SELECT $1, $2, 'system', 'project.migration.config_collision_preserved_bot',
                 $3 || ':' || r.old_scope, 'persona:' || r.bot, 'ok',
                 (
                   jsonb_build_object('table', $3, 'projectId', r.project_id, 'oldScope', r.old_scope, 'newScope', 'persona:' || r.bot)
                   || CASE WHEN $3 = 'sandbox_defaults' THEN jsonb_build_object('discardedSandboxId', r.json->>'sandboxId') ELSE '{}'::jsonb END
                 )::text
          FROM ranked r WHERE (r.bot_has_row OR r.rn > 1) %3$s
        )
        SELECT count(*) FROM inserted
        $cfg$,
        v_tbl,
        CASE WHEN v_tbl = 'sandbox_defaults' THEN $o$(t.json->>'sandboxId' IS NULL),$o$ ELSE '' END,
        CASE WHEN v_tbl = 'sandbox_defaults' THEN $w$AND r.json->>'sandboxId' IS NOT NULL$w$ ELSE '' END
      ) INTO v_rows USING t_id, now_ms, v_tbl;

      EXECUTE format($del$DELETE FROM public.%1$I WHERE tenant_id = $1 AND id IN (SELECT old_scope FROM _pm_project)$del$, v_tbl) USING t_id;
      GET DIAGNOSTICS v_del = ROW_COUNT;

      IF v_clones > 0 OR v_rows > 0 OR v_del > 0 THEN
        v_mutated := array_append(v_mutated, v_tbl);
      END IF;
    END LOOP;

    INSERT INTO public.audit_log(tenant_id, at, principal_id, action, resource, scope_label, detail)
    SELECT t_id, now_ms, 'system', CASE action WHEN 'skip' THEN 'project.migration.skipped_empty_orphaned'
      WHEN 'merge' THEN 'project.migration.merged' ELSE 'project.migration.created' END,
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
  DROP FUNCTION pg_temp._pm_strings(jsonb);
  DROP FUNCTION pg_temp._pm_owned_scopes(uuid,bigint);
  DROP FUNCTION pg_temp._pm_active_grant(jsonb,bigint);
  DROP FUNCTION pg_temp._pm_live_invite(jsonb,bigint);
  DROP TABLE _pm_trig_out, _pm_trig, _pm_tidy_archive, _pm_web_roster, _pm_seed, _pm_inactive, _pm_audience, _pm_member, _pm_identity, _pm_alias, _pm_chat, _pm_live_thread, _pm_project;
END
$_$;

CREATE FUNCTION public.qm_move_exact_personal_scopes() RETURNS TABLE(scope_table text, scope_tenant uuid, moved_rows bigint, dropped_rows bigint)
    LANGUAGE plpgsql
    AS $_$
DECLARE
  target record;
  hit record;
  swap record;
  body text;
  rewritten jsonb;
  found boolean;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS personal_scope_tally(tbl text, tenant_id uuid, moved bigint, dropped bigint) ON COMMIT DROP;
  CREATE TEMP TABLE IF NOT EXISTS personal_scope_dropped(tbl text, tenant_id uuid, row_data jsonb) ON COMMIT DROP;
  FOR target IN 
  SELECT c.table_name::text AS tbl, c.column_name::text AS col,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
   WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.data_type = 'text'
     AND (c.column_name LIKE '%scope_id' OR c.column_name = 'created_in_scope'
          OR (c.column_name = 'id' AND EXISTS (SELECT 1 FROM information_schema.columns j
                                                WHERE j.table_schema = c.table_schema AND j.table_name = c.table_name
                                                  AND j.column_name = 'json' AND j.data_type = 'jsonb')))
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I t JOIN personal_scope_moves m ON t.%2$I = ''personal:'' || m.alias %3$s)',
      target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END) INTO found;
    CONTINUE WHEN NOT found;
    BEGIN
      EXECUTE format(
        'WITH moved AS (UPDATE %1$I t SET %2$I = m.to_scope FROM personal_scope_moves m WHERE t.%2$I = ''personal:'' || m.alias %3$s RETURNING %4$s AS tenant)
         INSERT INTO personal_scope_tally SELECT %1$L, tenant, count(*), 0 FROM moved GROUP BY 2',
        target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END);
    EXCEPTION WHEN unique_violation THEN
      FOR hit IN EXECUTE format(
        'SELECT t.ctid AS row_id, m.to_scope, %4$s AS tenant FROM %1$I t JOIN personal_scope_moves m ON t.%2$I = ''personal:'' || m.alias %3$s',
        target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END)
      LOOP
        BEGIN
          EXECUTE format('UPDATE %I SET %I = $1 WHERE ctid = $2', target.tbl, target.col) USING hit.to_scope, hit.row_id;
          INSERT INTO personal_scope_tally VALUES (target.tbl, hit.tenant, 1, 0);
        EXCEPTION WHEN unique_violation THEN
          EXECUTE format('INSERT INTO personal_scope_dropped SELECT %1$L, $2, to_jsonb(t) FROM %1$I t WHERE ctid = $1',
            target.tbl) USING hit.row_id, hit.tenant;
          EXECUTE format('DELETE FROM %I WHERE ctid = $1', target.tbl) USING hit.row_id;
          INSERT INTO personal_scope_tally VALUES (target.tbl, hit.tenant, 0, 1);
        END;
      END LOOP;
    END;
  END LOOP;
  FOR target IN 
  SELECT c.table_name::text AS tbl, c.column_name::text AS col,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
   WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.udt_name = '_text'
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I t CROSS JOIN LATERAL unnest(t.%2$I) u(e)
                      JOIN personal_scope_moves m ON u.e = ''personal:'' || m.alias %3$s)', target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END) INTO found;
    CONTINUE WHEN NOT found;
    EXECUTE format(
      'WITH moved AS (UPDATE %1$I t SET %2$I = ARRAY(
           SELECT coalesce((SELECT m.to_scope FROM personal_scope_moves m WHERE u.e = ''personal:'' || m.alias %3$s LIMIT 1), u.e)
             FROM unnest(t.%2$I) WITH ORDINALITY u(e, n) ORDER BY u.n)
         WHERE EXISTS (SELECT 1 FROM unnest(t.%2$I) u(e) JOIN personal_scope_moves m ON u.e = ''personal:'' || m.alias %3$s)
         RETURNING %4$s AS tenant)
       INSERT INTO personal_scope_tally SELECT %1$L, tenant, count(*), 0 FROM moved GROUP BY 2',
      target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END);
  END LOOP;
  FOR target IN 
  SELECT c.table_name::text AS tbl,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name
                                     AND i.column_name = 'id' AND i.data_type = 'text'
   WHERE c.table_schema = current_schema() AND c.column_name = 'json' AND c.data_type = 'jsonb'
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    FOR hit IN EXECUTE format(
      'SELECT t.ctid AS row_id, %2$s AS tenant, t.json FROM %1$I t WHERE t.json::text LIKE ''%%"personal:%%''',
      target.tbl, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END)
    LOOP
      body := hit.json::text;
      FOR swap IN SELECT DISTINCT v.s, mv.to_scope
                 FROM (SELECT x #>> '{}' AS s FROM jsonb_path_query(hit.json, 'strict $.** ? (@.type() == "string" && @ starts with "personal:")') x) v
                 JOIN personal_scope_moves mv ON mv.alias = CASE WHEN position('@' IN btrim(substr(v.s, 10))) > 0 THEN lower(btrim(substr(v.s, 10))) ELSE btrim(substr(v.s, 10)) END AND (hit.tenant IS NULL OR mv.tenant_id = hit.tenant)
      LOOP
        body := replace(body, to_jsonb(swap.s)::text, to_jsonb(swap.to_scope)::text);
      END LOOP;
      CONTINUE WHEN body = hit.json::text;
      rewritten := body::jsonb;
      IF hit.json ? 'backingScopeId' THEN rewritten := jsonb_set(rewritten, '{backingScopeId}', hit.json -> 'backingScopeId'); END IF;
      EXECUTE format('UPDATE %I SET json = $1 WHERE ctid = $2', target.tbl) USING rewritten, hit.row_id;
      INSERT INTO personal_scope_tally VALUES (target.tbl || '.json', hit.tenant, 1, 0);
    END LOOP;
  END LOOP;
  RETURN QUERY SELECT t.tbl, t.tenant_id, sum(t.moved)::bigint, sum(t.dropped)::bigint
                 FROM personal_scope_tally t GROUP BY 1, 2;
  DELETE FROM personal_scope_tally;
END $_$;

CREATE FUNCTION public.qm_move_personal_scopes() RETURNS TABLE(scope_table text, scope_tenant uuid, moved_rows bigint, dropped_rows bigint)
    LANGUAGE plpgsql
    AS $_$
DECLARE
  target record;
  hit record;
  swap record;
  body text;
  rewritten jsonb;
  found boolean;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS personal_scope_tally(tbl text, tenant_id uuid, moved bigint, dropped bigint) ON COMMIT DROP;
  CREATE TEMP TABLE IF NOT EXISTS personal_scope_dropped(tbl text, tenant_id uuid, row_data jsonb) ON COMMIT DROP;
  FOR target IN 
  SELECT c.table_name::text AS tbl, c.column_name::text AS col,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
   WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.data_type = 'text'
     AND (c.column_name LIKE '%scope_id' OR c.column_name = 'created_in_scope'
          OR (c.column_name = 'id' AND EXISTS (SELECT 1 FROM information_schema.columns j
                                                WHERE j.table_schema = c.table_schema AND j.table_name = c.table_name
                                                  AND j.column_name = 'json' AND j.data_type = 'jsonb')))
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I t JOIN personal_scope_moves m ON t.%2$I LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(t.%2$I, 10))) > 0 THEN lower(btrim(substr(t.%2$I, 10))) ELSE btrim(substr(t.%2$I, 10)) END %3$s)',
      target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END) INTO found;
    CONTINUE WHEN NOT found;
    BEGIN
      EXECUTE format(
        'WITH moved AS (UPDATE %1$I t SET %2$I = m.to_scope FROM personal_scope_moves m WHERE t.%2$I LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(t.%2$I, 10))) > 0 THEN lower(btrim(substr(t.%2$I, 10))) ELSE btrim(substr(t.%2$I, 10)) END %3$s RETURNING %4$s AS tenant)
         INSERT INTO personal_scope_tally SELECT %1$L, tenant, count(*), 0 FROM moved GROUP BY 2',
        target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END);
    EXCEPTION WHEN unique_violation THEN
      FOR hit IN EXECUTE format(
        'SELECT t.ctid AS row_id, m.to_scope, %4$s AS tenant FROM %1$I t JOIN personal_scope_moves m ON t.%2$I LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(t.%2$I, 10))) > 0 THEN lower(btrim(substr(t.%2$I, 10))) ELSE btrim(substr(t.%2$I, 10)) END %3$s',
        target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END)
      LOOP
        BEGIN
          EXECUTE format('UPDATE %I SET %I = $1 WHERE ctid = $2', target.tbl, target.col) USING hit.to_scope, hit.row_id;
          INSERT INTO personal_scope_tally VALUES (target.tbl, hit.tenant, 1, 0);
        EXCEPTION WHEN unique_violation THEN
          EXECUTE format('INSERT INTO personal_scope_dropped SELECT %1$L, $2, to_jsonb(t) FROM %1$I t WHERE ctid = $1',
            target.tbl) USING hit.row_id, hit.tenant;
          EXECUTE format('DELETE FROM %I WHERE ctid = $1', target.tbl) USING hit.row_id;
          INSERT INTO personal_scope_tally VALUES (target.tbl, hit.tenant, 0, 1);
        END;
      END LOOP;
    END;
  END LOOP;
  FOR target IN 
  SELECT c.table_name::text AS tbl, c.column_name::text AS col,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
   WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.udt_name = '_text'
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I t CROSS JOIN LATERAL unnest(t.%2$I) u(e)
                      JOIN personal_scope_moves m ON u.e LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(u.e, 10))) > 0 THEN lower(btrim(substr(u.e, 10))) ELSE btrim(substr(u.e, 10)) END %3$s)', target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END) INTO found;
    CONTINUE WHEN NOT found;
    EXECUTE format(
      'WITH moved AS (UPDATE %1$I t SET %2$I = ARRAY(
           SELECT coalesce((SELECT m.to_scope FROM personal_scope_moves m WHERE u.e LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(u.e, 10))) > 0 THEN lower(btrim(substr(u.e, 10))) ELSE btrim(substr(u.e, 10)) END %3$s LIMIT 1), u.e)
             FROM unnest(t.%2$I) WITH ORDINALITY u(e, n) ORDER BY u.n)
         WHERE EXISTS (SELECT 1 FROM unnest(t.%2$I) u(e) JOIN personal_scope_moves m ON u.e LIKE ''personal:%%'' AND m.alias = CASE WHEN position(''@'' IN btrim(substr(u.e, 10))) > 0 THEN lower(btrim(substr(u.e, 10))) ELSE btrim(substr(u.e, 10)) END %3$s)
         RETURNING %4$s AS tenant)
       INSERT INTO personal_scope_tally SELECT %1$L, tenant, count(*), 0 FROM moved GROUP BY 2',
      target.tbl, target.col, CASE WHEN target.tenanted THEN 'AND m.tenant_id = t.tenant_id' ELSE '' END, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END);
  END LOOP;
  FOR target IN 
  SELECT c.table_name::text AS tbl,
         EXISTS (SELECT 1 FROM information_schema.columns k
                  WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
                    AND k.column_name = 'tenant_id') AS tenanted
    FROM information_schema.columns c
    JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name
                                     AND i.column_name = 'id' AND i.data_type = 'text'
   WHERE c.table_schema = current_schema() AND c.column_name = 'json' AND c.data_type = 'jsonb'
     AND c.table_name::text <> ALL (ARRAY['sprites_initialization', 'smolmachines_sandbox_bodies', 'e2b_sandbox_bodies', 'modal_sandbox_bodies', 'aws_sandbox_bodies', 'render_sandbox_bodies', 'render_scratch_bodies', 'render_sandbox_cleanup', 'render_sandbox_namespace', 'do_managed_agents_sandbox_bodies', 'superserve_sandbox_bodies', 'sandbox_routing', 'sandbox_loads']) LOOP
    FOR hit IN EXECUTE format(
      'SELECT t.ctid AS row_id, %2$s AS tenant, t.json FROM %1$I t WHERE t.json::text LIKE ''%%"personal:%%''',
      target.tbl, CASE WHEN target.tenanted THEN 't.tenant_id' ELSE 'NULL::uuid' END)
    LOOP
      body := hit.json::text;
      FOR swap IN SELECT DISTINCT v.s, mv.to_scope
                 FROM (SELECT x #>> '{}' AS s FROM jsonb_path_query(hit.json, 'strict $.** ? (@.type() == "string" && @ starts with "personal:")') x) v
                 JOIN personal_scope_moves mv ON mv.alias = CASE WHEN position('@' IN btrim(substr(v.s, 10))) > 0 THEN lower(btrim(substr(v.s, 10))) ELSE btrim(substr(v.s, 10)) END AND (hit.tenant IS NULL OR mv.tenant_id = hit.tenant)
      LOOP
        body := replace(body, to_jsonb(swap.s)::text, to_jsonb(swap.to_scope)::text);
      END LOOP;
      CONTINUE WHEN body = hit.json::text;
      rewritten := body::jsonb;
      IF hit.json ? 'backingScopeId' THEN rewritten := jsonb_set(rewritten, '{backingScopeId}', hit.json -> 'backingScopeId'); END IF;
      EXECUTE format('UPDATE %I SET json = $1 WHERE ctid = $2', target.tbl) USING rewritten, hit.row_id;
      INSERT INTO personal_scope_tally VALUES (target.tbl || '.json', hit.tenant, 1, 0);
    END LOOP;
  END LOOP;
  RETURN QUERY SELECT t.tbl, t.tenant_id, sum(t.moved)::bigint, sum(t.dropped)::bigint
                 FROM personal_scope_tally t GROUP BY 1, 2;
  DELETE FROM personal_scope_tally;
END $_$;

CREATE FUNCTION public.qm_refuse_project_write() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Projects moved to Bots; stop the old writer and upgrade it' USING ERRCODE = '55000';
END
$$;

CREATE FUNCTION public.qm_self_serve_provisioned(tenant uuid, key text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  BEGIN
    UPDATE tenant_external_orgs o SET provisioned_at = now() WHERE o.tenant = $1 AND o.provisioned_at IS NULL;
    IF FOUND THEN
      UPDATE tenants t SET settings = t.settings || jsonb_build_object('modelGatewayKey', $2, 'serving', true)
        WHERE t.id = $1;
    END IF;
  END $_$;

CREATE FUNCTION public.qm_self_serve_tenant(issuer text, org text, brand text) RETURNS TABLE(tenant uuid, created boolean, provisioned boolean, serving boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  DECLARE found uuid; fresh boolean := false;
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qm-self-serve:' || $1 || chr(10) || $2, 0));
    SELECT o.tenant INTO found FROM tenant_external_orgs o WHERE o.issuer = $1 AND o.org_id = $2;
    IF found IS NULL THEN
      IF NOT EXISTS (SELECT 1 FROM tenants) THEN
        RETURN;
      END IF;
      INSERT INTO tenants(settings) VALUES (jsonb_build_object('brandName', $3, 'serving', false, 'deploymentModelKey', false))
        RETURNING id INTO found;
      INSERT INTO tenant_external_orgs(issuer, org_id, tenant) VALUES ($1, $2, found);
      fresh := true;
    END IF;
    RETURN QUERY SELECT found, fresh, o.provisioned_at IS NOT NULL, t.settings->>'serving' IS DISTINCT FROM 'false'
      FROM tenants t JOIN tenant_external_orgs o ON o.tenant = t.id WHERE t.id = found;
  END $_$;

CREATE FUNCTION public.qm_serving_tenants() RETURNS SETOF uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      BEGIN
        RETURN QUERY SELECT id FROM tenants
          WHERE settings->>'serving' IS DISTINCT FROM 'false' OR qm_boot_tenant() IS NOT NULL;
      END $$;

CREATE FUNCTION public.qm_set_tenant_handle(handle text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  BEGIN
    IF qm_tenant_handle(jsonb_build_object('handle', handle)) IS DISTINCT FROM handle THEN
      RAISE invalid_parameter_value USING MESSAGE = 'invalid app handle';
    END IF;
    UPDATE tenants SET settings = jsonb_set(settings, '{handle}', to_jsonb(handle)) WHERE id = qm_bound_tenant();
  END $$;

CREATE FUNCTION public.qm_sync_app_host() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.json->>'name' IS NOT DISTINCT FROM NEW.json->>'name' THEN RETURN NULL; END IF;
    DELETE FROM app_hosts h WHERE h.tenant = NEW.tenant_id AND h.deployment_id = NEW.id;
    INSERT INTO app_hosts(label, tenant, deployment_id)
      SELECT label, NEW.tenant_id, NEW.id
        FROM (SELECT qm_app_host_label(t.settings, coalesce(NEW.json->>'name', NEW.id)) AS label
                FROM tenants t WHERE t.id = NEW.tenant_id) found
       WHERE label IS NOT NULL;
    RETURN NULL;
  END $$;

CREATE FUNCTION public.qm_sync_tenant_app_hosts() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  BEGIN
    IF qm_tenant_handle(NEW.settings) IS DISTINCT FROM qm_tenant_handle(OLD.settings) THEN
      PERFORM qm_sync_tenant_app_hosts(NEW.id);
    END IF;
    RETURN NULL;
  END $$;

CREATE FUNCTION public.qm_sync_tenant_app_hosts(tenant uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  DELETE FROM app_hosts h WHERE h.tenant = $1;
  INSERT INTO app_hosts(label, tenant, deployment_id)
    SELECT label, $1, id
      FROM (SELECT qm_app_host_label(t.settings, coalesce(d.json->>'name', d.id)) AS label, d.id
              FROM deployments d JOIN tenants t ON t.id = d.tenant_id WHERE d.tenant_id = $1) found
     WHERE label IS NOT NULL;
$_$;

CREATE FUNCTION public.qm_tenant_for_app_handle(handle text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT id FROM tenants WHERE qm_tenant_handle(settings) = lower(handle)
$$;

CREATE FUNCTION public.qm_tenant_for_app_host(label text) RETURNS uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  DECLARE found uuid;
  BEGIN
    SELECT h.tenant INTO found FROM app_hosts h WHERE h.label = lower($1);
    IF found IS NOT NULL THEN RETURN found; END IF;
    RETURN qm_tenant_for_deployment($1);
  END $_$;

CREATE FUNCTION public.qm_tenant_for_consent_link(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM consent_links WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_deployment(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM deployments WHERE id = $1 OR json->>'name' = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_external_org(issuer text, org text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
  SELECT o.tenant FROM tenant_external_orgs o
    WHERE o.issuer = $1 AND o.org_id = $2 AND o.tenant IN (SELECT qm_serving_tenants())
  $_$;

CREATE FUNCTION public.qm_tenant_for_loop_ingress(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM loop_ingress WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_oauth_flow(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM oauth_flows WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_secret_drop(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM secret_drops WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_share(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM session_shares WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_slack_bridge(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(id))[1] FROM tenants WHERE settings->>'slackBridgeToken' = $1 HAVING count(*) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_slack_team(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM slack_installation WHERE json->>'teamId' = $1 AND json->>'disabled' IS DISTINCT FROM 'true') found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_for_webhook(key text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT (array_agg(DISTINCT tenant_id))[1] FROM (SELECT tenant_id FROM webhooks WHERE id = $1) found HAVING count(DISTINCT tenant_id) = 1 $_$;

CREATE FUNCTION public.qm_tenant_handle(settings jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
      SELECT CASE WHEN h ~ '^[a-z0-9][a-z0-9-]{0,59}[a-z0-9]$' AND h <> ALL (ARRAY['auth', 'slack', 'mt', 'www', 'api', 'docs', 'apps', 'admin']) THEN h END
        FROM (SELECT coalesce(settings->>'handle',
          regexp_replace(lower(coalesce(settings->>'orgSlug', '')), '[^a-z0-9-]', '', 'g')) AS h) picked
    $_$;

CREATE FUNCTION public.qm_tenants_for_email(email text) RETURNS TABLE(tenant_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ BEGIN
      RETURN QUERY
        SELECT m.tenant_id FROM directory_members m
         WHERE lower(m.principal_id) = lower(email) AND m.type = 'internal'
        UNION
        SELECT g.tenant_id FROM admin_grants g WHERE lower(g.principal_id) = lower(email)
        UNION
        SELECT l.tenant_id FROM user_links l JOIN users u ON u.tenant_id = l.tenant_id AND u.id = l.user_id
            AND u.kind = 'person' AND u.offboarded_at IS NULL
            AND (u.source IS NOT NULL OR EXISTS (SELECT 1 FROM user_links s
              WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id AND s.alias_id <> u.primary_alias)) WHERE l.alias_id = lower(btrim(email));
    END $$;

CREATE FUNCTION public.qm_tenants_for_gmail(key text) RETURNS SETOF uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT DISTINCT tenant_id FROM loop_ingress
        WHERE json->>'kind' = 'gmail' AND json->'gmail'->>'email' = lower($1) AND json->>'enabled' = 'true' $_$;

CREATE FUNCTION public.qm_tenants_for_principal(principal text) RETURNS SETOF uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ BEGIN
        RETURN QUERY
          SELECT l.tenant_id FROM user_links l JOIN users u ON u.tenant_id = l.tenant_id AND u.id = l.user_id
            AND u.kind = 'person' AND u.offboarded_at IS NULL
            AND (u.source IS NOT NULL OR EXISTS (SELECT 1 FROM user_links s
              WHERE s.tenant_id = u.tenant_id AND s.user_id = u.id AND s.alias_id <> u.primary_alias)) WHERE l.alias_id = CASE WHEN position('@' IN btrim(principal)) > 0 THEN lower(btrim(principal)) ELSE btrim(principal) END
          UNION
          SELECT g.tenant_id FROM admin_grants g WHERE g.principal_id = principal
          UNION
          SELECT g.tenant_id FROM admin_grants g
            JOIN user_links o ON o.tenant_id = g.tenant_id AND o.alias_id = CASE WHEN position('@' IN btrim(g.principal_id)) > 0 THEN lower(btrim(g.principal_id)) ELSE btrim(g.principal_id) END
            JOIN user_links l ON l.tenant_id = o.tenant_id AND l.user_id = o.user_id
           WHERE l.alias_id = CASE WHEN position('@' IN btrim(principal)) > 0 THEN lower(btrim(principal)) ELSE btrim(principal) END;
      END $$;

CREATE FUNCTION public.qm_tenants_with_slack() RETURNS SETOF uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ BEGIN RETURN QUERY SELECT DISTINCT tenant_id FROM slack_installation WHERE json->>'disabled' IS DISTINCT FROM 'true' AND tenant_id IN (SELECT qm_serving_tenants()); END $$;

CREATE FUNCTION public.session_bot_work(spawn_meta text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  RETURN COALESCE(spawn_meta::jsonb -> 'botActor' = 'true'::jsonb, false);
EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
  RETURN false;
END $$;

CREATE FUNCTION public.spend_usage_json(t text) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
             DECLARE j jsonb;
             BEGIN
               IF t IS NULL OR octet_length(t) > 2000 OR NOT pg_input_is_valid(t, 'jsonb') THEN
                 RETURN NULL;
               END IF;
               j := t::jsonb;
               IF pg_input_is_valid(j ->> 'costUsd', 'double precision') IS NOT FALSE
                  AND pg_input_is_valid(j ->> 'input', 'bigint') IS NOT FALSE
                  AND pg_input_is_valid(j ->> 'output', 'bigint') IS NOT FALSE
                  AND pg_input_is_valid(j ->> 'cacheRead', 'bigint') IS NOT FALSE
                  AND pg_input_is_valid(j ->> 'cacheWrite', 'bigint') IS NOT FALSE THEN
                 RETURN j;
               END IF;
               RETURN NULL;
             END
             $$;

CREATE FUNCTION public.undelivered_delivery_tenants(text) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT DISTINCT tenant_id, $1 FROM deliveries
            WHERE delivered_at IS NULL AND expired_at IS NULL AND NOT shadow AND destination->>'type' = $1 AND tenant_id IN (SELECT qm_serving_tenants()) $_$;

SET LOCAL default_tablespace = '';

SET LOCAL default_table_access_method = heap;

CREATE TABLE public.ack_emoji (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.ack_emoji_picks (
    id bigint NOT NULL,
    org_id text NOT NULL,
    surface text NOT NULL,
    channel text NOT NULL,
    ts text NOT NULL,
    outcome text NOT NULL,
    picked text,
    icon text,
    message text,
    candidates text,
    model text,
    latency_ms integer,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.ack_emoji_picks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.ack_emoji_picks_id_seq OWNED BY public.ack_emoji_picks.id;

CREATE TABLE public.acl_grants (
    owner_scope_id text NOT NULL,
    path text NOT NULL,
    grantee_scope_id text NOT NULL,
    permission text NOT NULL,
    granted_by text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.acl_grants_version (
    only_row boolean DEFAULT true NOT NULL,
    v bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT acl_grants_version_only_row_check CHECK (only_row)
);

CREATE TABLE public.activity_seeds_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.admin_grants (
    principal_id text NOT NULL,
    scope_id text NOT NULL,
    role text NOT NULL,
    granted_by text,
    created_at bigint,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.ambient_judgments (
    id bigint NOT NULL,
    org_id text NOT NULL,
    surface text NOT NULL,
    container text NOT NULL,
    decision text NOT NULL,
    reason text,
    asked_by text,
    prompt text,
    model text,
    latency_ms integer,
    ts_from text,
    ts_to text,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    start_error text
);

CREATE SEQUENCE public.ambient_judgments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.ambient_judgments_id_seq OWNED BY public.ambient_judgments.id;

CREATE TABLE public.apns_devices (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.app_hosts (
    label text NOT NULL,
    tenant uuid NOT NULL,
    deployment_id text NOT NULL
);

CREATE TABLE public.app_page_views (
    id bigint NOT NULL,
    deployment_id text NOT NULL,
    version integer,
    viewer text,
    auth_mode text NOT NULL,
    at bigint NOT NULL,
    path text NOT NULL,
    ip text,
    user_agent text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.app_page_views_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.app_page_views_id_seq OWNED BY public.app_page_views.id;

CREATE TABLE public.app_pins (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.approval_grant_modes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.approval_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.approvals (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.audit_log (
    id bigint NOT NULL,
    at bigint NOT NULL,
    principal_id text NOT NULL,
    action text NOT NULL,
    resource text NOT NULL,
    scope_label text NOT NULL,
    status text,
    detail text,
    idempotency_key text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    impersonated_by text
);

CREATE SEQUENCE public.audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.audit_log_id_seq OWNED BY public.audit_log.id;

CREATE TABLE public.auth_broker_sessions (
    token_hash text NOT NULL,
    email text NOT NULL,
    authenticated_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    absolute_expires_at timestamp with time zone NOT NULL,
    idle_seconds integer NOT NULL
);

CREATE TABLE public.auto_pilot_reviews (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.aws_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.aws_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.base_model_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.blobs (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    sha256 bytea NOT NULL,
    size bigint NOT NULL,
    mime text,
    storage_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    CONSTRAINT blobs_sha256_check CHECK ((length(sha256) = 32)),
    CONSTRAINT blobs_size_check CHECK ((size >= 0)),
    CONSTRAINT blobs_storage_key_check CHECK ((storage_key <> ''::text))
);

CREATE TABLE public.branding_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.browse_max_steps_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.browser_sessions (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.budget_spend (
    id bigint NOT NULL,
    principal_id text NOT NULL,
    at bigint NOT NULL,
    usd double precision NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.budget_spend_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.budget_spend_id_seq OWNED BY public.budget_spend.id;

CREATE TABLE public.channel_files (
    org_id text NOT NULL,
    container text NOT NULL,
    ts text NOT NULL,
    file_id text NOT NULL,
    name text,
    mimetype text,
    created_at bigint NOT NULL,
    title text,
    size bigint,
    surface text DEFAULT 'slack'::text NOT NULL,
    account text DEFAULT ''::text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.channel_header_pin_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.channel_messages (
    org_id text NOT NULL,
    container text NOT NULL,
    ts text NOT NULL,
    sub text,
    author_id text,
    author_name text,
    text text DEFAULT ''::text NOT NULL,
    mentions jsonb,
    self boolean DEFAULT false NOT NULL,
    bot boolean DEFAULT false NOT NULL,
    mentions_self boolean DEFAULT false NOT NULL,
    edited_at bigint,
    deleted boolean DEFAULT false NOT NULL,
    created_at bigint NOT NULL,
    handled boolean DEFAULT false NOT NULL,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, COALESCE(text, ''::text))) STORED,
    deleted_at bigint,
    broadcast boolean DEFAULT false NOT NULL,
    subtype text,
    bot_id text,
    raw jsonb,
    surface text DEFAULT 'slack'::text NOT NULL,
    account text DEFAULT ''::text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    ambient_claimed boolean DEFAULT true NOT NULL
);

CREATE TABLE public.channel_policy (
    org_id text NOT NULL,
    container text NOT NULL,
    orders text DEFAULT ''::text NOT NULL,
    bots jsonb DEFAULT '{}'::jsonb NOT NULL,
    set_by text,
    updated_at bigint NOT NULL,
    ambient_enabled boolean,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.channel_policy_history (
    id bigint NOT NULL,
    org_id text NOT NULL,
    container text NOT NULL,
    orders text NOT NULL,
    set_by text,
    session_id text,
    created_at bigint NOT NULL,
    bots jsonb,
    ambient_enabled boolean,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.channel_policy_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.channel_policy_history_id_seq OWNED BY public.channel_policy_history.id;

CREATE TABLE public.channel_state (
    org_id text NOT NULL,
    container text NOT NULL,
    last_ts text,
    oldest_ts text,
    name text,
    kind text,
    members jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at bigint NOT NULL,
    surface text DEFAULT 'slack'::text NOT NULL,
    account text DEFAULT ''::text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    source jsonb
);

CREATE TABLE public.command_policies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.composio_returns (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.connector_clients (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.consent_links (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.context_requests (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.credential_daily_calls (
    slug text NOT NULL,
    day bigint NOT NULL,
    sent integer NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.credential_usage (
    id bigint NOT NULL,
    ts bigint NOT NULL,
    slug text NOT NULL,
    host text NOT NULL,
    status text NOT NULL,
    upstream_status integer,
    scope_label text NOT NULL,
    principal_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.credential_usage_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.credential_usage_id_seq OWNED BY public.credential_usage.id;

CREATE TABLE public.cron_fires (
    cron_id text NOT NULL,
    fire_key text NOT NULL,
    thread_ref text NOT NULL,
    session_id text,
    fired_at bigint NOT NULL,
    scheduled_at bigint,
    ended_at bigint,
    status text,
    note text,
    reply text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.crons (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.custom_model_providers (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deactivated_principals (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.decision_providers (
    provider_id text NOT NULL,
    protocol text NOT NULL,
    base_url text,
    credential text,
    updated_by text NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.decision_rules (
    rule_id text NOT NULL,
    hook text NOT NULL,
    question text NOT NULL,
    options json NOT NULL,
    provider_id text NOT NULL,
    model text NOT NULL,
    mode text NOT NULL,
    on_error text NOT NULL,
    updated_by text NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT decision_rules_mode_check CHECK ((mode = ANY (ARRAY['off'::text, 'observe'::text, 'enforce'::text])))
);

CREATE TABLE public.deliveries (
    id text NOT NULL,
    idempotency_key text NOT NULL,
    destination jsonb NOT NULL,
    text text NOT NULL,
    created_at bigint NOT NULL,
    delivered_at bigint,
    attachments jsonb,
    provenance jsonb,
    recipient_thread_ref text,
    shadow boolean DEFAULT false NOT NULL,
    deliver_latency_ms integer,
    slack_api_ms integer,
    claim_expires_at bigint,
    expired_at bigint,
    source_cron_id text,
    failed_reason text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    message_ts text,
    seq bigint NOT NULL
);

ALTER TABLE public.deliveries ALTER COLUMN seq ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.deliveries_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.deploy_git_repos (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deployment_access (
    id text NOT NULL,
    last_access_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deployment_drafts (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deployment_identity (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deployment_layer (
    id text NOT NULL,
    json jsonb NOT NULL
);

CREATE TABLE public.deployment_thumbnails (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.deployments (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.directory_channel_members (
    org_id text NOT NULL,
    channel_id text NOT NULL,
    principal_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.directory_channels (
    org_id text NOT NULL,
    channel_id text NOT NULL,
    name text NOT NULL,
    name_lc text NOT NULL,
    is_private boolean DEFAULT false NOT NULL,
    is_external boolean DEFAULT false NOT NULL,
    roster_known boolean DEFAULT false NOT NULL,
    observed_at bigint,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.directory_group_members (
    org_id text NOT NULL,
    group_id text NOT NULL,
    principal_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.directory_groups (
    org_id text NOT NULL,
    group_id text NOT NULL,
    roster_known boolean DEFAULT false NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    surface text NOT NULL,
    observed_at bigint
);

CREATE TABLE public.directory_members (
    org_id text NOT NULL,
    principal_id text NOT NULL,
    display_name text NOT NULL,
    display_name_lc text NOT NULL,
    type text NOT NULL,
    slack_id text,
    avatar_url text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    is_bot boolean
);

CREATE TABLE public.directory_meta (
    org_id text NOT NULL,
    workspace_url text,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    app_icon_url text
);

CREATE TABLE public.directory_sync (
    org_id text NOT NULL,
    members_hash text,
    channels_hash text,
    groups_hash text,
    updated_at bigint NOT NULL,
    members_synced_at bigint,
    channels_synced_at bigint,
    groups_synced_at bigint,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.do_managed_agents_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.durable_map_versions (
    tbl text NOT NULL,
    v bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.e2b_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.egress_events (
    id bigint NOT NULL,
    ts bigint NOT NULL,
    source text NOT NULL,
    host text NOT NULL,
    allowed boolean NOT NULL,
    scope_label text NOT NULL,
    port integer,
    verdict text,
    via text,
    peer_ip text,
    principal_id text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.egress_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.egress_events_id_seq OWNED BY public.egress_events.id;

CREATE TABLE public.egress_policies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.environment_attachments (
    scope_id text NOT NULL,
    environment_id text NOT NULL,
    attached_by text NOT NULL,
    attached_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.environments (
    id text NOT NULL,
    org_id text NOT NULL,
    name text,
    owner_actor_id text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.error_events (
    id bigint NOT NULL,
    ts bigint NOT NULL,
    scope_label text NOT NULL,
    category text NOT NULL,
    code text NOT NULL,
    message text NOT NULL,
    session_id text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.error_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.error_events_id_seq OWNED BY public.error_events.id;

CREATE TABLE public.external_members (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.external_slack_participants_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.feature_flags (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.file_artifact_deletions (
    id text NOT NULL,
    deleted_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.file_artifacts (
    id text NOT NULL,
    kind text DEFAULT 'file'::text NOT NULL,
    owner_scope_id text NOT NULL,
    path text NOT NULL,
    name text NOT NULL,
    mimetype text NOT NULL,
    size_bytes bigint NOT NULL,
    blob_key text,
    sha256 text,
    direction text NOT NULL,
    created_by text NOT NULL,
    created_in_scope text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    source text DEFAULT 'live'::text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.file_uploads (
    id text NOT NULL,
    actor_id text NOT NULL,
    state text NOT NULL,
    size_bytes bigint NOT NULL,
    expires_at bigint NOT NULL,
    data jsonb NOT NULL,
    next_attempt_at bigint DEFAULT 0 NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.fly_deploy_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.fly_deploy_ports (
    id text NOT NULL,
    json jsonb NOT NULL
);

CREATE TABLE public.fly_peer_claims (
    id text NOT NULL,
    json jsonb NOT NULL
);

CREATE TABLE public.idempotency (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.individual_model_auth_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.instance_heartbeats (
    instance_id text NOT NULL,
    build_sha text NOT NULL,
    started_at bigint NOT NULL,
    beat_at timestamp with time zone NOT NULL,
    running boolean DEFAULT false NOT NULL
);

CREATE TABLE public.interactive_fast_mode_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.items (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    session_id text NOT NULL,
    seq bigint NOT NULL,
    turn_id uuid,
    kind public.item_kind NOT NULL,
    author text,
    call_id text,
    elicit_id text,
    wake_cause public.wake_cause,
    error_code text,
    text text,
    tool text,
    step integer,
    variant text,
    is_error boolean,
    hidden boolean,
    external_id text,
    through_seq bigint,
    approved boolean,
    blob_sha bytea,
    search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, COALESCE(text, ''::text))) STORED,
    body jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    target_seq bigint,
    CONSTRAINT items_approved_kind CHECK (((approved IS NULL) OR (kind = 'ElicitationResponse'::public.item_kind))),
    CONSTRAINT items_author_check CHECK ((author <> ''::text)),
    CONSTRAINT items_author_kind CHECK (((author IS NULL) OR (kind = ANY (ARRAY['UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind, 'ElicitationResponse'::public.item_kind, 'Stop'::public.item_kind, 'RuntimeChange'::public.item_kind])))),
    CONSTRAINT items_blob_sha_kind CHECK (((blob_sha IS NULL) OR (kind = 'ToolResult'::public.item_kind))),
    CONSTRAINT items_body_check CHECK ((jsonb_typeof(body) = 'object'::text)),
    CONSTRAINT items_call_id_check CHECK ((call_id <> ''::text)),
    CONSTRAINT items_call_id_kind CHECK (((call_id IS NULL) OR (kind = ANY (ARRAY['ToolCall'::public.item_kind, 'ToolResult'::public.item_kind])))),
    CONSTRAINT items_elicit_id_check CHECK ((elicit_id <> ''::text)),
    CONSTRAINT items_elicit_id_kind CHECK (((elicit_id IS NOT NULL) = (kind = ANY (ARRAY['Elicitation'::public.item_kind, 'ElicitationResponse'::public.item_kind])))),
    CONSTRAINT items_error_code_check CHECK ((error_code <> ''::text)),
    CONSTRAINT items_error_code_kind CHECK (((error_code IS NOT NULL) = (kind = 'Error'::public.item_kind))),
    CONSTRAINT items_external_id_check CHECK ((external_id <> ''::text)),
    CONSTRAINT items_external_id_kind CHECK (((external_id IS NULL) OR (kind = 'UserMessage'::public.item_kind))),
    CONSTRAINT items_hidden_kind CHECK (((hidden IS NULL) OR (kind = 'UserMessage'::public.item_kind))),
    CONSTRAINT items_is_error_kind CHECK (((is_error IS NULL) OR (kind = 'ToolResult'::public.item_kind))),
    CONSTRAINT items_seq_check CHECK ((seq >= 0)),
    CONSTRAINT items_step_check CHECK ((step >= 0)),
    CONSTRAINT items_step_kind CHECK (((step IS NULL) OR (kind = ANY (ARRAY['ToolCall'::public.item_kind, 'ToolResult'::public.item_kind, 'Reasoning'::public.item_kind, 'AgentMessage'::public.item_kind])))),
    CONSTRAINT items_target_seq_kind CHECK (((target_seq IS NULL) OR (kind = 'Retraction'::public.item_kind))),
    CONSTRAINT items_text_check CHECK ((text <> ''::text)),
    CONSTRAINT items_text_kind CHECK (((text IS NULL) OR (kind = ANY (ARRAY['UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind, 'AgentMessage'::public.item_kind, 'Reasoning'::public.item_kind, 'ToolResult'::public.item_kind, 'Error'::public.item_kind, 'ContextCompaction'::public.item_kind])))),
    CONSTRAINT items_through_seq_kind CHECK (((through_seq IS NULL) OR (kind = 'ContextCompaction'::public.item_kind))),
    CONSTRAINT items_tool_call_id_present CHECK (((call_id IS NOT NULL) OR (kind <> ALL (ARRAY['ToolCall'::public.item_kind, 'ToolResult'::public.item_kind])))),
    CONSTRAINT items_tool_check CHECK ((tool <> ''::text)),
    CONSTRAINT items_tool_kind CHECK (((tool IS NULL) OR (kind = ANY (ARRAY['ToolCall'::public.item_kind, 'ToolResult'::public.item_kind])))),
    CONSTRAINT items_variant_check CHECK ((variant = ANY (ARRAY['narration'::text, 'files_delivered'::text]))),
    CONSTRAINT items_variant_kind CHECK (((variant IS NULL) OR (kind = 'AgentMessage'::public.item_kind))),
    CONSTRAINT items_wake_cause_kind CHECK (((wake_cause IS NOT NULL) = (kind = 'Wake'::public.item_kind)))
);

CREATE TABLE public.keychain_asks (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.keychain_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.keychain_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.llm_prompt_envelopes (
    hash text NOT NULL,
    body text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loop_ingress (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loop_ingress_deliveries (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loop_items (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loop_outputs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loop_ship_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.loops (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.mcp_servers (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.meetings (
    id uuid NOT NULL,
    session_id text NOT NULL,
    owner text NOT NULL,
    app text,
    timezone text NOT NULL,
    started_at bigint NOT NULL,
    last_seen_at bigint NOT NULL,
    ended_at bigint,
    calendar jsonb NOT NULL,
    start_run_id text,
    stop_run_id text,
    notes jsonb DEFAULT '{}'::jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    check_in_slot integer DEFAULT 0 NOT NULL,
    shared_at bigint
);

CREATE TABLE public.memory_facts (
    id bigint NOT NULL,
    scope_id text NOT NULL,
    text text NOT NULL,
    sensitivity text NOT NULL,
    sources text[] DEFAULT '{}'::text[] NOT NULL,
    source_unknown boolean NOT NULL,
    author text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    deleted_at bigint,
    text_hash text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    session_id text
);

CREATE SEQUENCE public.memory_facts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.memory_facts_id_seq OWNED BY public.memory_facts.id;

CREATE TABLE public.memory_registry (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.memory_tidy_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.modal_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.model_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.model_registry (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.monitors (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.oauth_flows (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.org_ambient_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.participants (
    session_id text NOT NULL,
    principal_id text NOT NULL,
    title text,
    archived boolean DEFAULT false NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    color text,
    read_at bigint,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    notified_at bigint
);

CREATE TABLE public.persona_access (
    persona_id text NOT NULL,
    grantee_scope_id text NOT NULL,
    role text NOT NULL,
    granted_by uuid NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    CONSTRAINT persona_access_grantee_scope_id_check CHECK ((split_part(grantee_scope_id, ':'::text, 1) = ANY (ARRAY['personal'::text, 'team'::text, 'org'::text, 'channel'::text, 'group'::text]))),
    CONSTRAINT persona_access_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'write'::text, 'read'::text])))
);

CREATE TABLE public.persona_versions (
    persona_id text NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    instructions text NOT NULL,
    icon jsonb,
    restored_from integer,
    edited_by uuid NOT NULL,
    edited_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT persona_versions_version_check CHECK ((version > 0))
);

CREATE TABLE public.personas (
    id text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    instructions text DEFAULT ''::text NOT NULL,
    icon jsonb,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT personas_name_check CHECK ((btrim(name) <> ''::text))
);

CREATE TABLE public.pinned_sessions (
    scope_id text NOT NULL,
    session_id text NOT NULL,
    pinned_by text NOT NULL,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT pinned_sessions_scope_id_check CHECK (((split_part(scope_id, ':'::text, 1) = ANY (ARRAY['personal'::text, 'channel'::text, 'team'::text, 'org'::text, 'group'::text, 'persona'::text])) AND (POSITION((':'::text) IN (scope_id)) > 0) AND (substr(scope_id, (POSITION((':'::text) IN (scope_id)) + 1)) <> ''::text)))
);

CREATE TABLE public.porter_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.process_sessions (
    process_id text NOT NULL,
    scope_id text NOT NULL,
    kind text NOT NULL,
    command text NOT NULL,
    started_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    status text NOT NULL,
    session_ref text,
    run_id text,
    sandbox_id text,
    purpose text,
    credential_files jsonb,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    bot_actor text
);

CREATE TABLE public.project_bot_map (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    project_id text NOT NULL,
    bot_id text,
    action text NOT NULL,
    migrated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_bot_map_action_check CHECK ((action = ANY (ARRAY['create'::text, 'merge'::text, 'skip'::text]))),
    CONSTRAINT project_bot_map_check CHECK (((action = 'skip'::text) = (bot_id IS NULL)))
);

CREATE TABLE public.projects (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.prompt_snapshots (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.qm_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.render_app_storage (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.render_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.render_deploy_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.render_sandbox_bases (
    id text NOT NULL,
    json jsonb NOT NULL
);

CREATE TABLE public.render_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.render_sandbox_cleanup (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.render_scratch_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.run_activity (
    id bigint NOT NULL,
    run_id text NOT NULL,
    seq bigint NOT NULL,
    parent_seq bigint,
    type text NOT NULL,
    payload jsonb NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE SEQUENCE public.run_activity_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.run_activity_id_seq OWNED BY public.run_activity.id;

CREATE TABLE public.run_signals (
    id bigint NOT NULL,
    run_id text NOT NULL,
    kind text NOT NULL,
    text text,
    payload jsonb,
    created_at bigint NOT NULL,
    consumed_at bigint,
    dedupe_key text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    replay_outcome jsonb
);

CREATE SEQUENCE public.run_signals_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.run_signals_id_seq OWNED BY public.run_signals.id;

CREATE TABLE public.runs (
    id text NOT NULL,
    session_id text NOT NULL,
    status text NOT NULL,
    request text NOT NULL,
    result text,
    idempotency_key text,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 3 NOT NULL,
    lease_token text,
    lease_expires_at bigint,
    worker_id text,
    created_at bigint NOT NULL,
    started_at bigint,
    finished_at bigint,
    delivery_state text,
    error_attempts integer DEFAULT 0 NOT NULL,
    seq bigint NOT NULL,
    turn_user_seq bigint,
    retry_after bigint DEFAULT 0 NOT NULL,
    returned_at bigint,
    last_stop text,
    claim_priority smallint DEFAULT 2 NOT NULL,
    preemptions integer DEFAULT 0 NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    handbacks integer DEFAULT 0 NOT NULL,
    bot_limited boolean DEFAULT false NOT NULL
);

CREATE SEQUENCE public.runs_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.runs_seq_seq OWNED BY public.runs.seq;

CREATE TABLE public.sandbox_defaults (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.sandbox_loads (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.sandbox_resource_rollout (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.sandbox_resources (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.sandbox_routing (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.secret_drops (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.security_postures (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_goals (
    session_id text NOT NULL,
    objective text NOT NULL,
    status text NOT NULL,
    floor jsonb,
    token_cap bigint,
    tokens_used bigint DEFAULT 0 NOT NULL,
    active_ms bigint,
    active_since timestamp with time zone,
    completion_note text,
    cancel_note text,
    governor jsonb,
    pause_reason text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT session_goals_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'complete'::text, 'cancelled'::text])))
);

CREATE TABLE public.session_llm_requests (
    id text NOT NULL,
    session_id text NOT NULL,
    turn_seq integer,
    step integer NOT NULL,
    model text NOT NULL,
    scope_label text NOT NULL,
    truncated boolean DEFAULT false NOT NULL,
    created_at bigint NOT NULL,
    ttft_ms integer,
    duration_ms integer,
    step_gap_ms integer,
    tool_wall_json text,
    usage_json text,
    transport_json text,
    gap_phases_json text,
    prompt_hash text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_mailbox (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_pins (
    id text NOT NULL,
    session_id text NOT NULL,
    text text,
    entry_seq integer,
    added_by text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_shares (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_spend_days (
    day bigint NOT NULL,
    rows jsonb NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.session_spend_dirty (
    day bigint,
    session_id text,
    writer xid8 DEFAULT pg_current_xact_id() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT session_spend_dirty_check CHECK ((num_nonnulls(day, session_id) = 1))
);

CREATE TABLE public.sessions (
    id text NOT NULL,
    type text NOT NULL,
    scope_id text NOT NULL,
    thread_ref text NOT NULL,
    created_at bigint NOT NULL,
    title text,
    channel_name text,
    surface text,
    last_activity bigint,
    messages integer,
    turns integer,
    forked_from_session_id text,
    forked_from_title text,
    fork_boundary_seq integer,
    origin text,
    origin_id text,
    parent_session_id text,
    spawn_meta text,
    first_user_preview text,
    last_user_preview text,
    client_tools jsonb,
    last_user_activity bigint,
    side_chat jsonb,
    slack_binding jsonb,
    runtime jsonb,
    persona_id text,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    bot_work boolean GENERATED ALWAYS AS (public.session_bot_work(spawn_meta)) STORED NOT NULL,
    ephemeral boolean DEFAULT false NOT NULL,
    fire_and_forget boolean DEFAULT false NOT NULL,
    CONSTRAINT sessions_fork_provenance_pair CHECK (((forked_from_session_id IS NULL) = (fork_boundary_seq IS NULL)))
)
WITH (fillfactor='70');

CREATE TABLE public.sharing_postures (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.skill_bundles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.skill_packs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.skills (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_accounts (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_emoji_catalog (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_installation (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_session_status (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_staged_envelopes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.slack_task_acknowledgements (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.smolmachines_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.soul_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.soul_history (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.source_auth_replay (
    event_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE public.spend_limit_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.sprites_initialization (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.suggested_activity_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.superserve_config_epochs (
    id text NOT NULL,
    json jsonb NOT NULL
);

CREATE TABLE public.superserve_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.swarms (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.team_members (
    team_id text NOT NULL,
    principal_id text NOT NULL,
    role text NOT NULL,
    added_by text NOT NULL,
    added_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT team_members_role_check CHECK ((role = ANY (ARRAY['member'::text, 'admin'::text])))
);

CREATE TABLE public.team_rooms (
    team_id text NOT NULL,
    scope_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.teams (
    team_id text NOT NULL,
    name text NOT NULL,
    isolated_in_open boolean DEFAULT false NOT NULL,
    created_by text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.tenant_external_orgs (
    issuer text NOT NULL,
    org_id text NOT NULL,
    tenant uuid NOT NULL,
    provisioned_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.tenants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT tenants_settings_check CHECK ((jsonb_typeof(settings) = 'object'::text))
);

CREATE TABLE public.todo_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.user_links (
    alias_id text NOT NULL,
    user_id uuid NOT NULL,
    evidence text NOT NULL,
    linked_by uuid,
    created_at timestamp with time zone NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT user_links_alias_id_check CHECK ((alias_id <> ''::text))
);

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    primary_alias text NOT NULL,
    kind text DEFAULT 'person'::text NOT NULL,
    first_seen_at timestamp with time zone,
    source text,
    offboarded_at timestamp with time zone,
    offboarded_by uuid,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    display_name text,
    CONSTRAINT users_check CHECK (((first_seen_at IS NULL) = (source IS NULL))),
    CONSTRAINT users_check1 CHECK (((offboarded_at IS NOT NULL) OR (offboarded_by IS NULL))),
    CONSTRAINT users_display_name_check CHECK (((display_name IS NULL) OR ((display_name <> ''::text) AND (char_length(display_name) <= 200)))),
    CONSTRAINT users_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'app'::text]))),
    CONSTRAINT users_source_check CHECK ((source = ANY (ARRAY['turn'::text, 'invite'::text, 'admin'::text])))
);

CREATE TABLE public.web_activity (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.web_ui_state (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.webhook_history (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.webhooks (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

CREATE TABLE public.webui_model_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);

ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN id SET DEFAULT nextval('public.ack_emoji_picks_id_seq'::regclass);

ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN id SET DEFAULT nextval('public.ambient_judgments_id_seq'::regclass);

ALTER TABLE ONLY public.app_page_views ALTER COLUMN id SET DEFAULT nextval('public.app_page_views_id_seq'::regclass);

ALTER TABLE ONLY public.audit_log ALTER COLUMN id SET DEFAULT nextval('public.audit_log_id_seq'::regclass);

ALTER TABLE ONLY public.budget_spend ALTER COLUMN id SET DEFAULT nextval('public.budget_spend_id_seq'::regclass);

ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN id SET DEFAULT nextval('public.channel_policy_history_id_seq'::regclass);

ALTER TABLE ONLY public.credential_usage ALTER COLUMN id SET DEFAULT nextval('public.credential_usage_id_seq'::regclass);

ALTER TABLE ONLY public.egress_events ALTER COLUMN id SET DEFAULT nextval('public.egress_events_id_seq'::regclass);

ALTER TABLE ONLY public.error_events ALTER COLUMN id SET DEFAULT nextval('public.error_events_id_seq'::regclass);

ALTER TABLE ONLY public.memory_facts ALTER COLUMN id SET DEFAULT nextval('public.memory_facts_id_seq'::regclass);

ALTER TABLE ONLY public.run_activity ALTER COLUMN id SET DEFAULT nextval('public.run_activity_id_seq'::regclass);

ALTER TABLE ONLY public.run_signals ALTER COLUMN id SET DEFAULT nextval('public.run_signals_id_seq'::regclass);

ALTER TABLE ONLY public.runs ALTER COLUMN seq SET DEFAULT nextval('public.runs_seq_seq'::regclass);

ALTER TABLE ONLY public.ack_emoji_picks
    ADD CONSTRAINT ack_emoji_picks_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.ack_emoji
    ADD CONSTRAINT ack_emoji_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.acl_grants
    ADD CONSTRAINT acl_grants_pkey PRIMARY KEY (tenant_id, owner_scope_id, path, grantee_scope_id, permission);

ALTER TABLE ONLY public.acl_grants_version
    ADD CONSTRAINT acl_grants_version_pkey PRIMARY KEY (tenant_id, only_row);

ALTER TABLE ONLY public.activity_seeds_configs
    ADD CONSTRAINT activity_seeds_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.admin_grants
    ADD CONSTRAINT admin_grants_pkey PRIMARY KEY (tenant_id, principal_id, scope_id, role);

ALTER TABLE ONLY public.ambient_judgments
    ADD CONSTRAINT ambient_judgments_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.apns_devices
    ADD CONSTRAINT apns_devices_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.app_hosts
    ADD CONSTRAINT app_hosts_deployment UNIQUE (tenant, deployment_id);

ALTER TABLE ONLY public.app_hosts
    ADD CONSTRAINT app_hosts_pkey PRIMARY KEY (label);

ALTER TABLE ONLY public.app_page_views
    ADD CONSTRAINT app_page_views_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.app_pins
    ADD CONSTRAINT app_pins_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.approval_grant_modes
    ADD CONSTRAINT approval_grant_modes_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.approval_grants
    ADD CONSTRAINT approval_grants_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.auth_broker_sessions
    ADD CONSTRAINT auth_broker_sessions_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY public.auto_pilot_reviews
    ADD CONSTRAINT auto_pilot_reviews_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.aws_deploy_bodies
    ADD CONSTRAINT aws_deploy_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.aws_sandbox_bodies
    ADD CONSTRAINT aws_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.base_model_configs
    ADD CONSTRAINT base_model_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.blobs
    ADD CONSTRAINT blobs_pkey PRIMARY KEY (tenant_id, sha256);

ALTER TABLE ONLY public.branding_configs
    ADD CONSTRAINT branding_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.browse_max_steps_configs
    ADD CONSTRAINT browse_max_steps_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.browser_sessions
    ADD CONSTRAINT browser_sessions_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.budget_spend
    ADD CONSTRAINT budget_spend_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.channel_files
    ADD CONSTRAINT channel_files_pkey PRIMARY KEY (tenant_id, org_id, surface, account, container, ts, file_id);

ALTER TABLE ONLY public.channel_header_pin_flag
    ADD CONSTRAINT channel_header_pin_flag_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.channel_messages
    ADD CONSTRAINT channel_messages_pkey PRIMARY KEY (tenant_id, org_id, surface, account, container, ts);

ALTER TABLE ONLY public.channel_policy_history
    ADD CONSTRAINT channel_policy_history_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.channel_policy
    ADD CONSTRAINT channel_policy_pkey PRIMARY KEY (tenant_id, org_id, container);

ALTER TABLE ONLY public.channel_state
    ADD CONSTRAINT channel_state_pkey PRIMARY KEY (tenant_id, org_id, surface, account, container);

ALTER TABLE ONLY public.command_policies
    ADD CONSTRAINT command_policies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.composio_returns
    ADD CONSTRAINT composio_returns_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.connector_clients
    ADD CONSTRAINT connector_clients_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.consent_links
    ADD CONSTRAINT consent_links_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.context_requests
    ADD CONSTRAINT context_requests_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.credential_daily_calls
    ADD CONSTRAINT credential_daily_calls_pkey PRIMARY KEY (tenant_id, slug, day);

ALTER TABLE ONLY public.credential_usage
    ADD CONSTRAINT credential_usage_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.cron_fires
    ADD CONSTRAINT cron_fires_pkey PRIMARY KEY (tenant_id, cron_id, fire_key);

ALTER TABLE ONLY public.crons
    ADD CONSTRAINT crons_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.custom_model_providers
    ADD CONSTRAINT custom_model_providers_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deactivated_principals
    ADD CONSTRAINT deactivated_principals_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.decision_providers
    ADD CONSTRAINT decision_providers_pkey PRIMARY KEY (tenant_id, provider_id);

ALTER TABLE ONLY public.decision_rules
    ADD CONSTRAINT decision_rules_pkey PRIMARY KEY (tenant_id, rule_id);

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_idempotency_key_key UNIQUE (tenant_id, idempotency_key);

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deploy_git_repos
    ADD CONSTRAINT deploy_git_repos_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deployment_access
    ADD CONSTRAINT deployment_access_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deployment_drafts
    ADD CONSTRAINT deployment_drafts_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deployment_identity
    ADD CONSTRAINT deployment_identity_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deployment_layer
    ADD CONSTRAINT deployment_layer_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.deployment_thumbnails
    ADD CONSTRAINT deployment_thumbnails_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.directory_channel_members
    ADD CONSTRAINT directory_channel_members_pkey PRIMARY KEY (tenant_id, org_id, channel_id, principal_id);

ALTER TABLE ONLY public.directory_channels
    ADD CONSTRAINT directory_channels_pkey PRIMARY KEY (tenant_id, org_id, channel_id);

ALTER TABLE ONLY public.directory_group_members
    ADD CONSTRAINT directory_group_members_pkey PRIMARY KEY (tenant_id, org_id, group_id, principal_id);

ALTER TABLE ONLY public.directory_groups
    ADD CONSTRAINT directory_groups_pkey PRIMARY KEY (tenant_id, org_id, group_id);

ALTER TABLE ONLY public.directory_members
    ADD CONSTRAINT directory_members_pkey PRIMARY KEY (tenant_id, org_id, principal_id);

ALTER TABLE ONLY public.directory_meta
    ADD CONSTRAINT directory_meta_pkey PRIMARY KEY (tenant_id, org_id);

ALTER TABLE ONLY public.directory_sync
    ADD CONSTRAINT directory_sync_pkey PRIMARY KEY (tenant_id, org_id);

ALTER TABLE ONLY public.do_managed_agents_sandbox_bodies
    ADD CONSTRAINT do_managed_agents_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.durable_map_versions
    ADD CONSTRAINT durable_map_versions_pkey PRIMARY KEY (tenant_id, tbl);

ALTER TABLE ONLY public.e2b_sandbox_bodies
    ADD CONSTRAINT e2b_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.egress_events
    ADD CONSTRAINT egress_events_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.egress_policies
    ADD CONSTRAINT egress_policies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.environment_attachments
    ADD CONSTRAINT environment_attachments_pkey PRIMARY KEY (tenant_id, scope_id);

ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.error_events
    ADD CONSTRAINT error_events_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.external_members
    ADD CONSTRAINT external_members_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.external_slack_participants_flag
    ADD CONSTRAINT external_slack_participants_flag_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.feature_flags
    ADD CONSTRAINT feature_flags_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.file_artifact_deletions
    ADD CONSTRAINT file_artifact_deletions_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.file_artifacts
    ADD CONSTRAINT file_artifacts_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.file_uploads
    ADD CONSTRAINT file_uploads_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.fly_deploy_configs
    ADD CONSTRAINT fly_deploy_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.fly_deploy_ports
    ADD CONSTRAINT fly_deploy_ports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.fly_peer_claims
    ADD CONSTRAINT fly_peer_claims_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.idempotency
    ADD CONSTRAINT idempotency_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.individual_model_auth_flag
    ADD CONSTRAINT individual_model_auth_flag_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.instance_heartbeats
    ADD CONSTRAINT instance_heartbeats_pkey PRIMARY KEY (instance_id);

ALTER TABLE ONLY public.interactive_fast_mode_flag
    ADD CONSTRAINT interactive_fast_mode_flag_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.items
    ADD CONSTRAINT items_pkey PRIMARY KEY (tenant_id, session_id, seq);

ALTER TABLE ONLY public.keychain_asks
    ADD CONSTRAINT keychain_asks_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.keychain_credentials
    ADD CONSTRAINT keychain_credentials_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.keychain_grants
    ADD CONSTRAINT keychain_grants_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.llm_prompt_envelopes
    ADD CONSTRAINT llm_prompt_envelopes_pkey PRIMARY KEY (tenant_id, hash);

ALTER TABLE ONLY public.loop_ingress_deliveries
    ADD CONSTRAINT loop_ingress_deliveries_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.loop_ingress
    ADD CONSTRAINT loop_ingress_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.loop_items
    ADD CONSTRAINT loop_items_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.loop_outputs
    ADD CONSTRAINT loop_outputs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.loop_ship_grants
    ADD CONSTRAINT loop_ship_grants_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.loops
    ADD CONSTRAINT loops_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.mcp_servers
    ADD CONSTRAINT mcp_servers_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT meetings_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT meetings_session_key UNIQUE (tenant_id, session_id);

ALTER TABLE ONLY public.memory_facts
    ADD CONSTRAINT memory_facts_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.memory_registry
    ADD CONSTRAINT memory_registry_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.memory_tidy_profiles
    ADD CONSTRAINT memory_tidy_profiles_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.modal_sandbox_bodies
    ADD CONSTRAINT modal_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.model_credentials
    ADD CONSTRAINT model_credentials_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.model_registry
    ADD CONSTRAINT model_registry_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.monitors
    ADD CONSTRAINT monitors_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.oauth_flows
    ADD CONSTRAINT oauth_flows_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.org_ambient_flag
    ADD CONSTRAINT org_ambient_flag_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.participants
    ADD CONSTRAINT participants_pkey PRIMARY KEY (tenant_id, session_id, principal_id);

ALTER TABLE ONLY public.persona_access
    ADD CONSTRAINT persona_access_pkey PRIMARY KEY (tenant_id, persona_id, grantee_scope_id);

ALTER TABLE ONLY public.persona_versions
    ADD CONSTRAINT persona_versions_pkey PRIMARY KEY (tenant_id, persona_id, version);

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.pinned_sessions
    ADD CONSTRAINT pinned_sessions_pkey PRIMARY KEY (tenant_id, scope_id, session_id);

ALTER TABLE ONLY public.porter_deploy_bodies
    ADD CONSTRAINT porter_deploy_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.process_sessions
    ADD CONSTRAINT process_sessions_pkey PRIMARY KEY (tenant_id, process_id);

ALTER TABLE ONLY public.project_bot_map
    ADD CONSTRAINT project_bot_map_pkey PRIMARY KEY (tenant_id, project_id);

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.prompt_snapshots
    ADD CONSTRAINT prompt_snapshots_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.qm_settings
    ADD CONSTRAINT qm_settings_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.render_app_storage
    ADD CONSTRAINT render_app_storage_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.render_deploy_bodies
    ADD CONSTRAINT render_deploy_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.render_deploy_credentials
    ADD CONSTRAINT render_deploy_credentials_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.render_sandbox_bases
    ADD CONSTRAINT render_sandbox_bases_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.render_sandbox_bodies
    ADD CONSTRAINT render_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.render_sandbox_cleanup
    ADD CONSTRAINT render_sandbox_cleanup_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.render_scratch_bodies
    ADD CONSTRAINT render_scratch_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.run_activity
    ADD CONSTRAINT run_activity_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.run_signals
    ADD CONSTRAINT run_signals_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_idempotency_key_key UNIQUE (tenant_id, idempotency_key);

ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sandbox_defaults
    ADD CONSTRAINT sandbox_defaults_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sandbox_loads
    ADD CONSTRAINT sandbox_loads_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sandbox_resource_rollout
    ADD CONSTRAINT sandbox_resource_rollout_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sandbox_resources
    ADD CONSTRAINT sandbox_resources_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sandbox_routing
    ADD CONSTRAINT sandbox_routing_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.secret_drops
    ADD CONSTRAINT secret_drops_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.security_postures
    ADD CONSTRAINT security_postures_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_pkey PRIMARY KEY (tenant_id, session_id);

ALTER TABLE ONLY public.session_llm_requests
    ADD CONSTRAINT session_llm_requests_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.session_mailbox
    ADD CONSTRAINT session_mailbox_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.session_pins
    ADD CONSTRAINT session_pins_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.session_shares
    ADD CONSTRAINT session_shares_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.session_spend_days
    ADD CONSTRAINT session_spend_days_pkey PRIMARY KEY (tenant_id, day);

ALTER TABLE ONLY public.session_spend_dirty
    ADD CONSTRAINT session_spend_dirty_day_writer_key UNIQUE (tenant_id, day, writer);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_thread_ref_key UNIQUE (tenant_id, thread_ref);

ALTER TABLE ONLY public.sharing_postures
    ADD CONSTRAINT sharing_postures_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.skill_bundles
    ADD CONSTRAINT skill_bundles_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.skill_packs
    ADD CONSTRAINT skill_packs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_accounts
    ADD CONSTRAINT slack_accounts_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_emoji_catalog
    ADD CONSTRAINT slack_emoji_catalog_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_installation
    ADD CONSTRAINT slack_installation_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_session_status
    ADD CONSTRAINT slack_session_status_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_staged_envelopes
    ADD CONSTRAINT slack_staged_envelopes_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.slack_task_acknowledgements
    ADD CONSTRAINT slack_task_acknowledgements_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.smolmachines_sandbox_bodies
    ADD CONSTRAINT smolmachines_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.soul_configs
    ADD CONSTRAINT soul_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.soul_history
    ADD CONSTRAINT soul_history_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.source_auth_replay
    ADD CONSTRAINT source_auth_replay_pkey PRIMARY KEY (event_id);

ALTER TABLE ONLY public.spend_limit_configs
    ADD CONSTRAINT spend_limit_configs_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.sprites_initialization
    ADD CONSTRAINT sprites_initialization_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.suggested_activity_profiles
    ADD CONSTRAINT suggested_activity_profiles_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.superserve_config_epochs
    ADD CONSTRAINT superserve_config_epochs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.superserve_sandbox_bodies
    ADD CONSTRAINT superserve_sandbox_bodies_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.swarms
    ADD CONSTRAINT swarms_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_pkey PRIMARY KEY (tenant_id, team_id, principal_id);

ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_pkey PRIMARY KEY (tenant_id, team_id, scope_id);

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_pkey PRIMARY KEY (tenant_id, team_id);

ALTER TABLE ONLY public.tenant_external_orgs
    ADD CONSTRAINT tenant_external_orgs_pkey PRIMARY KEY (issuer, org_id);

ALTER TABLE ONLY public.tenant_external_orgs
    ADD CONSTRAINT tenant_external_orgs_tenant_key UNIQUE (tenant);

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.todo_profiles
    ADD CONSTRAINT todo_profiles_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.user_links
    ADD CONSTRAINT user_links_pkey PRIMARY KEY (tenant_id, alias_id);

ALTER TABLE ONLY public.user_links
    ADD CONSTRAINT user_links_user_id_alias_id_key UNIQUE (tenant_id, user_id, alias_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_primary_alias_key UNIQUE (tenant_id, primary_alias);

ALTER TABLE ONLY public.web_activity
    ADD CONSTRAINT web_activity_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.web_ui_state
    ADD CONSTRAINT web_ui_state_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webhook_history
    ADD CONSTRAINT webhook_history_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (tenant_id, id);

ALTER TABLE ONLY public.webui_model_configs
    ADD CONSTRAINT webui_model_configs_pkey PRIMARY KEY (tenant_id, id);

CREATE INDEX ack_emoji_picks_org_channel_created ON public.ack_emoji_picks USING btree (org_id, channel, created_at DESC);

CREATE INDEX ack_emoji_picks_org_created ON public.ack_emoji_picks USING btree (org_id, created_at DESC, id DESC);

CREATE INDEX ack_emoji_picks_org_outcome ON public.ack_emoji_picks USING btree (org_id, outcome);

CREATE INDEX acl_grants_by_grantee ON public.acl_grants USING btree (grantee_scope_id, path text_pattern_ops);

CREATE INDEX ambient_judgments_org_container_created ON public.ambient_judgments USING btree (org_id, container, created_at DESC);

CREATE INDEX ambient_judgments_org_created ON public.ambient_judgments USING btree (org_id, created_at DESC, id DESC);

CREATE INDEX ambient_judgments_org_decision ON public.ambient_judgments USING btree (org_id, decision);

CREATE INDEX apns_devices_principalid_fold ON public.apns_devices USING hash (lower((json ->> 'principalId'::text)));

CREATE INDEX apns_devices_principalid_unicode ON public.apns_devices USING btree (id) WHERE ((json ->> 'principalId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX app_page_views_by_at ON public.app_page_views USING btree (at);

CREATE INDEX app_page_views_by_deployment_at ON public.app_page_views USING btree (deployment_id, at DESC);

CREATE INDEX app_page_views_by_viewer ON public.app_page_views USING btree (tenant_id, viewer, deployment_id, at DESC);

CREATE INDEX approval_grants_actorid_fold ON public.approval_grants USING hash (lower((json ->> 'actorId'::text)));

CREATE INDEX approval_grants_actorid_unicode ON public.approval_grants USING btree (id) WHERE ((json ->> 'actorId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX approvals_cardto_fold ON public.approvals USING hash (lower((json ->> 'cardTo'::text)));

CREATE INDEX approvals_cardto_unicode ON public.approvals USING btree (id) WHERE ((json ->> 'cardTo'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX approvals_sessionid_fold ON public.approvals USING hash (lower((json ->> 'sessionId'::text)));

CREATE INDEX approvals_sessionid_unicode ON public.approvals USING btree (id) WHERE ((json ->> 'sessionId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX audit_log_by_action ON public.audit_log USING btree (action, at DESC);

CREATE INDEX audit_log_by_at ON public.audit_log USING btree (at DESC);

CREATE UNIQUE INDEX audit_log_by_idempotency_key ON public.audit_log USING btree (tenant_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);

CREATE INDEX audit_log_by_scope_at ON public.audit_log USING btree (scope_label, at DESC);

CREATE INDEX audit_log_resource_trgm ON public.audit_log USING gin (tenant_id, resource public.gin_trgm_ops);

CREATE INDEX auth_broker_sessions_email ON public.auth_broker_sessions USING btree (email);

CREATE INDEX auth_broker_sessions_expiry ON public.auth_broker_sessions USING btree (expires_at);

CREATE INDEX budget_spend_by_principal_at ON public.budget_spend USING btree (principal_id, at);

CREATE INDEX channel_messages_bots_by_container ON public.channel_messages USING btree (org_id, container, surface, account, COALESCE(bot_id, author_id), ts) WHERE (bot AND (NOT self));

CREATE INDEX channel_messages_by_container ON public.channel_messages USING btree (org_id, container, ts);

CREATE INDEX channel_messages_by_sub ON public.channel_messages USING btree (org_id, container, sub, ts);

CREATE INDEX channel_messages_deleted_by_container ON public.channel_messages USING btree (org_id, container, deleted_at) WHERE (deleted_at > 0);

CREATE INDEX channel_messages_edited_by_container ON public.channel_messages USING btree (org_id, container, edited_at) WHERE (edited_at > 0);

CREATE INDEX channel_messages_live_by_container ON public.channel_messages USING btree (org_id, container) WHERE (deleted = false);

CREATE INDEX channel_messages_tsv ON public.channel_messages USING gin (tsv);

CREATE INDEX channel_policy_history_container ON public.channel_policy_history USING btree (org_id, container, id DESC);

CREATE INDEX consent_links_inbound_id ON public.consent_links USING btree (id);

CREATE INDEX credential_usage_by_scope_ts ON public.credential_usage USING btree (scope_label, ts DESC);

CREATE INDEX credential_usage_by_slug_ts_id ON public.credential_usage USING btree (slug, ts DESC, id DESC);

CREATE INDEX credential_usage_by_ts ON public.credential_usage USING btree (ts DESC);

CREATE INDEX crons_ownerscopeid_fold ON public.crons USING hash (lower((json ->> 'ownerScopeId'::text)));

CREATE INDEX crons_ownerscopeid_unicode ON public.crons USING btree (id) WHERE ((json ->> 'ownerScopeId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX crons_resource_search_gin ON public.crons USING gin (to_tsvector('simple'::regconfig, ((((COALESCE((json ->> 'title'::text), ''::text) || ' '::text) || COALESCE((json ->> 'action'::text), ''::text)) || ' '::text) || COALESCE((json ->> 'message'::text), ''::text))));

CREATE INDEX crons_sharedfrom_fold ON public.crons USING hash (lower((json ->> 'sharedFrom'::text)));

CREATE INDEX crons_sharedfrom_unicode ON public.crons USING btree (id) WHERE ((json ->> 'sharedFrom'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX decision_rules_hook ON public.decision_rules USING btree (hook) WHERE (mode <> 'off'::text);

CREATE INDEX deployments_inbound_id ON public.deployments USING btree (id);

CREATE INDEX deployments_inbound_name ON public.deployments USING btree (((json ->> 'name'::text))) WHERE ((json ->> 'name'::text) IS NOT NULL);

CREATE UNIQUE INDEX deployments_name_unique ON public.deployments USING btree (tenant_id, ((json ->> 'name'::text))) WHERE ((json ->> 'name'::text) IS NOT NULL);

CREATE INDEX deployments_resource_search_gin ON public.deployments USING gin (to_tsvector('simple'::regconfig, ((COALESCE((json ->> 'displayName'::text), (json ->> 'name'::text), ''::text) || ' '::text) || COALESCE((json ->> 'name'::text), ''::text))));

CREATE INDEX directory_channel_members_principal ON public.directory_channel_members USING btree (org_id, principal_id, channel_id);

CREATE INDEX directory_channels_lower_cid ON public.directory_channels USING btree (org_id, lower(channel_id));

CREATE INDEX directory_channels_name ON public.directory_channels USING btree (org_id, name_lc);

CREATE INDEX directory_group_members_principal ON public.directory_group_members USING btree (org_id, principal_id, group_id);

CREATE INDEX directory_members_lower_pid ON public.directory_members USING btree (org_id, lower(principal_id));

CREATE INDEX directory_members_name ON public.directory_members USING btree (org_id, display_name_lc);

CREATE INDEX directory_members_slack_id ON public.directory_members USING btree (org_id, slack_id);

CREATE INDEX egress_events_by_scope_ts ON public.egress_events USING btree (scope_label, ts DESC);

CREATE INDEX egress_events_by_ts ON public.egress_events USING btree (ts DESC);

CREATE INDEX environment_attachments_by_env ON public.environment_attachments USING btree (environment_id);

CREATE INDEX error_events_by_scope_ts ON public.error_events USING btree (scope_label, ts DESC);

CREATE INDEX error_events_by_session_ts ON public.error_events USING btree (session_id, ts DESC);

CREATE INDEX error_events_by_ts ON public.error_events USING btree (ts DESC);

CREATE INDEX file_artifacts_owner_created ON public.file_artifacts USING btree (owner_scope_id, created_at DESC, id DESC);

CREATE INDEX file_artifacts_owner_path ON public.file_artifacts USING btree (owner_scope_id, path);

CREATE INDEX file_artifacts_scope_created ON public.file_artifacts USING btree (created_in_scope, created_at DESC, id DESC) WHERE (enabled = true);

CREATE INDEX file_uploads_actor_state ON public.file_uploads USING btree (actor_id, state);

CREATE INDEX file_uploads_expiry ON public.file_uploads USING btree (expires_at) WHERE (state <> ALL (ARRAY['complete'::text, 'aborted'::text]));

CREATE INDEX file_uploads_retry ON public.file_uploads USING btree (next_attempt_at, expires_at) WHERE (state <> ALL (ARRAY['complete'::text, 'aborted'::text, 'failed'::text]));

CREATE INDEX idx_cron_fires_cron_fired_at ON public.cron_fires USING btree (cron_id, fired_at DESC);

CREATE INDEX idx_cron_fires_thread_ref ON public.cron_fires USING btree (thread_ref);

CREATE INDEX idx_deliveries_message_ts ON public.deliveries USING btree (tenant_id, message_ts) WHERE (message_ts IS NOT NULL);

CREATE INDEX idx_deliveries_pending ON public.deliveries USING btree (((destination ->> 'type'::text)), created_at) WHERE (delivered_at IS NULL);

CREATE INDEX idx_deliveries_pending_heads ON public.deliveries USING btree (tenant_id, ((destination ->> 'type'::text)), ((destination ->> 'target'::text)), created_at, id) WHERE ((delivered_at IS NULL) AND (expired_at IS NULL) AND (NOT shadow));

CREATE INDEX idx_deliveries_pending_live ON public.deliveries USING btree (((destination ->> 'type'::text)), created_at) WHERE ((delivered_at IS NULL) AND (expired_at IS NULL));

CREATE INDEX idx_deliveries_recipient_thread ON public.deliveries USING btree (recipient_thread_ref, created_at) WHERE (recipient_thread_ref IS NOT NULL);

CREATE INDEX idx_deliveries_shadow ON public.deliveries USING btree (created_at) WHERE (shadow AND (delivered_at IS NULL));

CREATE INDEX idx_deliveries_source_session ON public.deliveries USING btree (((provenance ->> 'sourceSessionId'::text)), created_at) WHERE (provenance IS NOT NULL);

CREATE INDEX idx_deliveries_source_thread ON public.deliveries USING btree (((provenance ->> 'sourceThreadRef'::text)), created_at) WHERE (provenance IS NOT NULL);

CREATE INDEX idx_proc_scope_status ON public.process_sessions USING btree (scope_id, status);

CREATE INDEX idx_run_activity_created ON public.run_activity USING btree (created_at);

CREATE INDEX idx_run_activity_run ON public.run_activity USING btree (run_id, id);

CREATE INDEX idx_run_signals_pending ON public.run_signals USING btree (run_id) WHERE (consumed_at IS NULL);

CREATE INDEX idx_runs_created ON public.runs USING btree (created_at DESC);

CREATE UNIQUE INDEX idx_runs_one_running_per_session ON public.runs USING btree (tenant_id, session_id) WHERE (status = 'running'::text);

CREATE INDEX idx_runs_pending_child_returns ON public.runs USING btree (id) WHERE ((status = ANY (ARRAY['done'::text, 'failed'::text])) AND (returned_at IS NULL) AND (session_id ~~ 'agent:main:subagent:%'::text));

CREATE INDEX idx_runs_pending_priority ON public.runs USING btree (claim_priority, created_at, seq) WHERE (status = 'pending'::text);

CREATE INDEX idx_runs_session_active_created ON public.runs USING btree (session_id, created_at DESC) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]));

CREATE INDEX idx_runs_session_created_seq ON public.runs USING btree (session_id, created_at DESC, seq DESC);

CREATE INDEX idx_runs_status_created ON public.runs USING btree (status, created_at);

CREATE INDEX idx_runs_status_created_seq ON public.runs USING btree (status, created_at, seq);

CREATE INDEX idx_runs_terminal_finished ON public.runs USING btree (finished_at, id) WHERE (status = ANY (ARRAY['done'::text, 'failed'::text]));

CREATE INDEX idx_sessions_ephemeral_created ON public.sessions USING btree (id) WHERE (ephemeral = true);

CREATE INDEX idx_sessions_parent_session_id ON public.sessions USING btree (parent_session_id) WHERE (parent_session_id IS NOT NULL);

CREATE INDEX items_by_elicit ON public.items USING btree (tenant_id, session_id, elicit_id) WHERE (elicit_id IS NOT NULL);

CREATE INDEX items_by_external_id ON public.items USING btree (tenant_id, session_id, external_id) WHERE (external_id IS NOT NULL);

CREATE INDEX items_by_target_seq ON public.items USING btree (tenant_id, session_id, target_seq) WHERE (target_seq IS NOT NULL);

CREATE INDEX items_by_turn ON public.items USING btree (tenant_id, turn_id, seq) WHERE (turn_id IS NOT NULL);

CREATE INDEX items_human_prompt ON public.items USING btree (tenant_id, session_id, seq DESC) WHERE ((kind = ANY (ARRAY['UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind])) AND (hidden IS DISTINCT FROM true) AND (NOT (body @> '{"overheard": true}'::jsonb)) AND (((body ->> 'speakerId'::text) IS NOT NULL) OR (body @> '{"slackReplyReceipt": true}'::jsonb) OR ((kind = 'SteeringMessage'::public.item_kind) AND (author IS NOT NULL))));

CREATE INDEX items_message_search ON public.items USING gin (tenant_id, search) WHERE ((kind = ANY (ARRAY['UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind, 'AgentMessage'::public.item_kind])) AND (variant IS DISTINCT FROM 'files_delivered'::text) AND (text IS NOT NULL));

CREATE UNIQUE INDEX items_one_call_per_kind ON public.items USING btree (tenant_id, session_id, kind, md5(call_id)) WHERE (call_id IS NOT NULL);

CREATE INDEX items_session_kind_created ON public.items USING btree (tenant_id, session_id, kind, created_at);

CREATE INDEX items_user_turns_by_author ON public.items USING btree (tenant_id, author, created_at) WHERE ((author IS NOT NULL) AND (author !~~ 'system:%'::text) AND (kind = ANY (ARRAY['UserMessage'::public.item_kind, 'SteeringMessage'::public.item_kind])) AND (NOT (body @> '{"overheard": true}'::jsonb)));

CREATE INDEX keychain_credentials_ownerid_fold ON public.keychain_credentials USING hash (lower((json ->> 'ownerId'::text)));

CREATE INDEX keychain_credentials_ownerid_unicode ON public.keychain_credentials USING btree (id) WHERE ((json ->> 'ownerId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX keychain_grants_ownerid_fold ON public.keychain_grants USING hash (lower((json ->> 'ownerId'::text)));

CREATE INDEX keychain_grants_ownerid_unicode ON public.keychain_grants USING btree (id) WHERE ((json ->> 'ownerId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX llm_prompt_envelopes_created_at ON public.llm_prompt_envelopes USING btree (created_at);

CREATE INDEX loop_ingress_deliveries_queuekey_fold ON public.loop_ingress_deliveries USING hash (lower((json ->> 'queueKey'::text)));

CREATE INDEX loop_ingress_deliveries_queuekey_unicode ON public.loop_ingress_deliveries USING btree (id) WHERE ((json ->> 'queueKey'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX loop_ingress_inbound_id ON public.loop_ingress USING btree (id);

CREATE INDEX loop_ingress_loopid_fold ON public.loop_ingress USING hash (lower((json ->> 'loopId'::text)));

CREATE INDEX loop_ingress_loopid_unicode ON public.loop_ingress USING btree (id) WHERE ((json ->> 'loopId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX loop_items_loopid_fold ON public.loop_items USING hash (lower((json ->> 'loopId'::text)));

CREATE INDEX loop_items_loopid_unicode ON public.loop_items USING btree (id) WHERE ((json ->> 'loopId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX loop_outputs_itemid_fold ON public.loop_outputs USING hash (lower((json ->> 'itemId'::text)));

CREATE INDEX loop_outputs_itemid_unicode ON public.loop_outputs USING btree (id) WHERE ((json ->> 'itemId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX memory_facts_live ON public.memory_facts USING btree (scope_id, id) WHERE (deleted_at IS NULL);

CREATE INDEX monitors_ownerscopeid_fold ON public.monitors USING hash (lower((json ->> 'ownerScopeId'::text)));

CREATE INDEX monitors_ownerscopeid_unicode ON public.monitors USING btree (id) WHERE ((json ->> 'ownerScopeId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX oauth_flows_inbound_id ON public.oauth_flows USING btree (id);

CREATE INDEX participants_archived_by_principal ON public.participants USING btree (principal_id, session_id) WHERE archived;

CREATE INDEX participants_by_principal ON public.participants USING btree (principal_id, session_id);

CREATE INDEX participants_pinned_or_archived_by_principal ON public.participants USING btree (principal_id, session_id) WHERE (pinned OR archived);

CREATE INDEX persona_access_grantee ON public.persona_access USING btree (grantee_scope_id);

CREATE UNIQUE INDEX persona_access_one_pin ON public.persona_access USING btree (tenant_id, grantee_scope_id) WHERE pinned;

CREATE INDEX pinned_sessions_by_scope_pinned_at ON public.pinned_sessions USING btree (tenant_id, scope_id, pinned_at DESC, session_id DESC);

CREATE INDEX pinned_sessions_by_session ON public.pinned_sessions USING btree (tenant_id, session_id);

CREATE UNIQUE INDEX run_signals_by_dedupe_key ON public.run_signals USING btree (tenant_id, dedupe_key) WHERE (dedupe_key IS NOT NULL);

CREATE INDEX secret_drops_inbound_id ON public.secret_drops USING btree (id);

CREATE INDEX session_llm_requests_by_session ON public.session_llm_requests USING btree (session_id, created_at, step);

CREATE INDEX session_llm_requests_created_at ON public.session_llm_requests USING btree (created_at);

CREATE INDEX session_llm_requests_screens ON public.session_llm_requests USING btree (created_at DESC) WHERE (step = '-1'::integer);

CREATE INDEX session_llm_requests_session_spend_recovery ON public.session_llm_requests USING btree (session_id, created_at) WHERE (usage_json IS NOT NULL);

CREATE INDEX session_llm_requests_spend ON public.session_llm_requests USING btree (created_at, (((public.spend_usage_json(usage_json) ->> 'costUsd'::text))::double precision), (((public.spend_usage_json(usage_json) ->> 'input'::text))::bigint), (((public.spend_usage_json(usage_json) ->> 'output'::text))::bigint), (((public.spend_usage_json(usage_json) ->> 'cacheRead'::text))::bigint), (((public.spend_usage_json(usage_json) ->> 'cacheWrite'::text))::bigint)) INCLUDE (session_id, model, usage_json) WHERE ((usage_json IS NOT NULL) AND ((public.spend_usage_json(usage_json) IS NOT NULL) AND (((octet_length(session_id) + octet_length(model)) + octet_length(usage_json)) <= 2000)));

CREATE INDEX session_llm_requests_spend_wide ON public.session_llm_requests USING btree (created_at) WHERE ((usage_json IS NOT NULL) AND (NOT ((public.spend_usage_json(usage_json) IS NOT NULL) AND (((octet_length(session_id) + octet_length(model)) + octet_length(usage_json)) <= 2000))));

CREATE INDEX session_mailbox_recipientid_fold ON public.session_mailbox USING hash (lower((json ->> 'recipientId'::text)));

CREATE INDEX session_mailbox_recipientid_unicode ON public.session_mailbox USING btree (id) WHERE ((json ->> 'recipientId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX session_mailbox_wake_fold ON public.session_mailbox USING hash (lower((json ->> 'wake'::text)));

CREATE INDEX session_mailbox_wake_unicode ON public.session_mailbox USING btree (id) WHERE ((json ->> 'wake'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX session_pins_by_session ON public.session_pins USING btree (session_id, created_at);

CREATE INDEX session_shares_inbound_id ON public.session_shares USING btree (id);

CREATE INDEX sessions_by_activity ON public.sessions USING btree (COALESCE(last_activity, created_at) DESC, id DESC);

CREATE INDEX sessions_by_scope ON public.sessions USING btree (scope_id, created_at DESC);

CREATE INDEX sessions_by_scope_activity ON public.sessions USING btree (scope_id, COALESCE(last_activity, created_at) DESC, id DESC);

CREATE INDEX sessions_conversations_by_scope_activity ON public.sessions USING btree (scope_id, COALESCE(last_activity, created_at) DESC, id DESC) WHERE (origin = 'conversation'::text);

CREATE INDEX sessions_other_background_by_scope_activity ON public.sessions USING btree (scope_id, COALESCE(last_activity, created_at) DESC, id DESC) WHERE (origin <> ALL (ARRAY['conversation'::text, 'cron'::text]));

CREATE INDEX sessions_own_chats_by_user_activity ON public.sessions USING btree (tenant_id, COALESCE(last_user_activity, created_at) DESC, id DESC) WHERE ((parent_session_id IS NULL) AND (NOT ephemeral));

CREATE INDEX sessions_side_chat_origin ON public.sessions USING btree (forked_from_session_id) WHERE (side_chat IS NOT NULL);

CREATE INDEX skills_resource_name_idx ON public.skills USING btree ((((json -> 'manifest'::text) ->> 'name'::text)));

CREATE INDEX skills_resource_search_gin ON public.skills USING gin (to_tsvector('simple'::regconfig, ((COALESCE(((json -> 'manifest'::text) ->> 'name'::text), ''::text) || ' '::text) || COALESCE(((json -> 'manifest'::text) ->> 'description'::text), ''::text))));

CREATE INDEX skills_scopeid_fold ON public.skills USING hash (lower((json ->> 'scopeId'::text)));

CREATE INDEX skills_scopeid_unicode ON public.skills USING btree (id) WHERE ((json ->> 'scopeId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX source_auth_replay_expires_at ON public.source_auth_replay USING btree (expires_at);

CREATE INDEX swarms_pending_fold ON public.swarms USING hash (lower((json ->> 'pending'::text)));

CREATE INDEX swarms_pending_unicode ON public.swarms USING btree (id) WHERE ((json ->> 'pending'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX team_members_principal ON public.team_members USING btree (principal_id);

CREATE INDEX team_rooms_scope ON public.team_rooms USING btree (scope_id);

CREATE UNIQUE INDEX tenants_app_handle ON public.tenants USING btree (public.qm_tenant_handle(settings));

CREATE INDEX webhooks_inbound_id ON public.webhooks USING btree (id);

CREATE INDEX webhooks_ownerscopeid_fold ON public.webhooks USING hash (lower((json ->> 'ownerScopeId'::text)));

CREATE INDEX webhooks_ownerscopeid_unicode ON public.webhooks USING btree (id) WHERE ((json ->> 'ownerScopeId'::text) ~ '[^\x01-\x7f]'::text);

CREATE INDEX webhooks_resource_search_gin ON public.webhooks USING gin (to_tsvector('simple'::regconfig, ((COALESCE((json ->> 'action'::text), ''::text) || ' '::text) || COALESCE(((json -> 'verification'::text) ->> 'scheme'::text), ''::text))));

CREATE STATISTICS public.apns_devices_principalid_stats ON (json ->> 'principalId'::text) FROM public.apns_devices;

CREATE STATISTICS public.approval_grants_actorid_stats ON (json ->> 'actorId'::text) FROM public.approval_grants;

CREATE STATISTICS public.approvals_cardto_stats ON (json ->> 'cardTo'::text) FROM public.approvals;

CREATE STATISTICS public.approvals_sessionid_stats ON (json ->> 'sessionId'::text) FROM public.approvals;

CREATE STATISTICS public.crons_ownerscopeid_stats ON (json ->> 'ownerScopeId'::text) FROM public.crons;

CREATE STATISTICS public.crons_sharedfrom_stats ON (json ->> 'sharedFrom'::text) FROM public.crons;

CREATE STATISTICS public.keychain_credentials_ownerid_stats ON (json ->> 'ownerId'::text) FROM public.keychain_credentials;

CREATE STATISTICS public.keychain_grants_ownerid_stats ON (json ->> 'ownerId'::text) FROM public.keychain_grants;

CREATE STATISTICS public.loop_ingress_deliveries_queuekey_stats ON (json ->> 'queueKey'::text) FROM public.loop_ingress_deliveries;

CREATE STATISTICS public.loop_ingress_loopid_stats ON (json ->> 'loopId'::text) FROM public.loop_ingress;

CREATE STATISTICS public.loop_items_loopid_stats ON (json ->> 'loopId'::text) FROM public.loop_items;

CREATE STATISTICS public.loop_outputs_itemid_stats ON (json ->> 'itemId'::text) FROM public.loop_outputs;

CREATE STATISTICS public.monitors_ownerscopeid_stats ON (json ->> 'ownerScopeId'::text) FROM public.monitors;

CREATE STATISTICS public.session_mailbox_recipientid_stats ON (json ->> 'recipientId'::text) FROM public.session_mailbox;

CREATE STATISTICS public.session_mailbox_wake_stats ON (json ->> 'wake'::text) FROM public.session_mailbox;

CREATE STATISTICS public.skills_scopeid_stats ON (json ->> 'scopeId'::text) FROM public.skills;

CREATE STATISTICS public.swarms_pending_stats ON (json ->> 'pending'::text) FROM public.swarms;

CREATE STATISTICS public.webhooks_ownerscopeid_stats ON (json ->> 'ownerScopeId'::text) FROM public.webhooks;

CREATE TRIGGER acl_grants_bump AFTER INSERT OR DELETE OR UPDATE OR TRUNCATE ON public.acl_grants FOR EACH STATEMENT EXECUTE FUNCTION public.acl_grants_bump_version();

CREATE TRIGGER app_hosts_sync AFTER INSERT OR UPDATE OF json ON public.deployments FOR EACH ROW EXECUTE FUNCTION public.qm_sync_app_host();

CREATE TRIGGER app_hosts_sync AFTER UPDATE OF settings ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.qm_sync_tenant_app_hosts();

CREATE TRIGGER blobs_immutable BEFORE DELETE OR UPDATE ON public.blobs FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();

CREATE TRIGGER blobs_no_truncate BEFORE TRUNCATE ON public.blobs FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation();

CREATE TRIGGER items_append_only BEFORE UPDATE ON public.items FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation();

CREATE TRIGGER items_delete_through_session BEFORE DELETE ON public.items FOR EACH ROW EXECUTE FUNCTION public.forbid_direct_delete();

CREATE TRIGGER items_no_truncate BEFORE TRUNCATE ON public.items FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation();

CREATE TRIGGER memory_facts_text_hash BEFORE INSERT OR UPDATE OF text ON public.memory_facts FOR EACH ROW EXECUTE FUNCTION public.memory_facts_text_hash();

CREATE TRIGGER projects_read_only BEFORE INSERT OR DELETE OR UPDATE OR TRUNCATE ON public.projects FOR EACH STATEMENT EXECUTE FUNCTION public.qm_refuse_project_write();

CREATE TRIGGER session_llm_requests_spend_dirty AFTER INSERT OR DELETE OR UPDATE OF created_at, session_id, model, usage_json ON public.session_llm_requests FOR EACH ROW EXECUTE FUNCTION public.invalidate_request_spend();

CREATE TRIGGER sessions_spend_dirty AFTER INSERT OR DELETE OR UPDATE OF id, scope_id, origin, thread_ref, parent_session_id ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.invalidate_session_spend();

ALTER TABLE ONLY public.ack_emoji_picks
    ADD CONSTRAINT ack_emoji_picks_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.ack_emoji
    ADD CONSTRAINT ack_emoji_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.acl_grants
    ADD CONSTRAINT acl_grants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.acl_grants_version
    ADD CONSTRAINT acl_grants_version_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.activity_seeds_configs
    ADD CONSTRAINT activity_seeds_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.admin_grants
    ADD CONSTRAINT admin_grants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.ambient_judgments
    ADD CONSTRAINT ambient_judgments_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.apns_devices
    ADD CONSTRAINT apns_devices_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.app_hosts
    ADD CONSTRAINT app_hosts_deployment_fkey FOREIGN KEY (tenant, deployment_id) REFERENCES public.deployments(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.app_page_views
    ADD CONSTRAINT app_page_views_deployment_id_fkey FOREIGN KEY (tenant_id, deployment_id) REFERENCES public.deployments(tenant_id, id);

ALTER TABLE ONLY public.app_page_views
    ADD CONSTRAINT app_page_views_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.app_pins
    ADD CONSTRAINT app_pins_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.approval_grant_modes
    ADD CONSTRAINT approval_grant_modes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.approval_grants
    ADD CONSTRAINT approval_grants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.auto_pilot_reviews
    ADD CONSTRAINT auto_pilot_reviews_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.aws_deploy_bodies
    ADD CONSTRAINT aws_deploy_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.aws_sandbox_bodies
    ADD CONSTRAINT aws_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.base_model_configs
    ADD CONSTRAINT base_model_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.blobs
    ADD CONSTRAINT blobs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.branding_configs
    ADD CONSTRAINT branding_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.browse_max_steps_configs
    ADD CONSTRAINT browse_max_steps_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.browser_sessions
    ADD CONSTRAINT browser_sessions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.budget_spend
    ADD CONSTRAINT budget_spend_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_files
    ADD CONSTRAINT channel_files_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_header_pin_flag
    ADD CONSTRAINT channel_header_pin_flag_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_messages
    ADD CONSTRAINT channel_messages_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_policy_history
    ADD CONSTRAINT channel_policy_history_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_policy
    ADD CONSTRAINT channel_policy_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.channel_state
    ADD CONSTRAINT channel_state_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.command_policies
    ADD CONSTRAINT command_policies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.composio_returns
    ADD CONSTRAINT composio_returns_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.connector_clients
    ADD CONSTRAINT connector_clients_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.consent_links
    ADD CONSTRAINT consent_links_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.context_requests
    ADD CONSTRAINT context_requests_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.credential_daily_calls
    ADD CONSTRAINT credential_daily_calls_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.credential_usage
    ADD CONSTRAINT credential_usage_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.cron_fires
    ADD CONSTRAINT cron_fires_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.crons
    ADD CONSTRAINT crons_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.custom_model_providers
    ADD CONSTRAINT custom_model_providers_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deactivated_principals
    ADD CONSTRAINT deactivated_principals_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.decision_providers
    ADD CONSTRAINT decision_providers_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.decision_rules
    ADD CONSTRAINT decision_rules_provider_id_fkey FOREIGN KEY (tenant_id, provider_id) REFERENCES public.decision_providers(tenant_id, provider_id);

ALTER TABLE ONLY public.decision_rules
    ADD CONSTRAINT decision_rules_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deploy_git_repos
    ADD CONSTRAINT deploy_git_repos_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deployment_access
    ADD CONSTRAINT deployment_access_id_fkey FOREIGN KEY (tenant_id, id) REFERENCES public.deployments(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.deployment_access
    ADD CONSTRAINT deployment_access_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deployment_drafts
    ADD CONSTRAINT deployment_drafts_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deployment_identity
    ADD CONSTRAINT deployment_identity_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deployment_thumbnails
    ADD CONSTRAINT deployment_thumbnails_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_channel_members
    ADD CONSTRAINT directory_channel_members_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_channels
    ADD CONSTRAINT directory_channels_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_group_members
    ADD CONSTRAINT directory_group_members_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_groups
    ADD CONSTRAINT directory_groups_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_members
    ADD CONSTRAINT directory_members_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_meta
    ADD CONSTRAINT directory_meta_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.directory_sync
    ADD CONSTRAINT directory_sync_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.do_managed_agents_sandbox_bodies
    ADD CONSTRAINT do_managed_agents_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.durable_map_versions
    ADD CONSTRAINT durable_map_versions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.e2b_sandbox_bodies
    ADD CONSTRAINT e2b_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.egress_events
    ADD CONSTRAINT egress_events_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.egress_policies
    ADD CONSTRAINT egress_policies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.environment_attachments
    ADD CONSTRAINT environment_attachments_environment_id_fkey FOREIGN KEY (tenant_id, environment_id) REFERENCES public.environments(tenant_id, id);

ALTER TABLE ONLY public.environment_attachments
    ADD CONSTRAINT environment_attachments_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.error_events
    ADD CONSTRAINT error_events_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.external_members
    ADD CONSTRAINT external_members_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.external_slack_participants_flag
    ADD CONSTRAINT external_slack_participants_flag_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.feature_flags
    ADD CONSTRAINT feature_flags_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.file_artifact_deletions
    ADD CONSTRAINT file_artifact_deletions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.file_artifacts
    ADD CONSTRAINT file_artifacts_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.file_uploads
    ADD CONSTRAINT file_uploads_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.fly_deploy_configs
    ADD CONSTRAINT fly_deploy_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.idempotency
    ADD CONSTRAINT idempotency_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.individual_model_auth_flag
    ADD CONSTRAINT individual_model_auth_flag_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.interactive_fast_mode_flag
    ADD CONSTRAINT interactive_fast_mode_flag_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.items
    ADD CONSTRAINT items_blob FOREIGN KEY (tenant_id, blob_sha) REFERENCES public.blobs(tenant_id, sha256);

ALTER TABLE ONLY public.items
    ADD CONSTRAINT items_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.items
    ADD CONSTRAINT items_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.keychain_asks
    ADD CONSTRAINT keychain_asks_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.keychain_credentials
    ADD CONSTRAINT keychain_credentials_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.keychain_grants
    ADD CONSTRAINT keychain_grants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.llm_prompt_envelopes
    ADD CONSTRAINT llm_prompt_envelopes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loop_ingress_deliveries
    ADD CONSTRAINT loop_ingress_deliveries_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loop_ingress
    ADD CONSTRAINT loop_ingress_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loop_items
    ADD CONSTRAINT loop_items_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loop_outputs
    ADD CONSTRAINT loop_outputs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loop_ship_grants
    ADD CONSTRAINT loop_ship_grants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.loops
    ADD CONSTRAINT loops_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.mcp_servers
    ADD CONSTRAINT mcp_servers_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT meetings_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.meetings
    ADD CONSTRAINT meetings_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.memory_facts
    ADD CONSTRAINT memory_facts_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.memory_registry
    ADD CONSTRAINT memory_registry_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.memory_tidy_profiles
    ADD CONSTRAINT memory_tidy_profiles_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.modal_sandbox_bodies
    ADD CONSTRAINT modal_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.model_credentials
    ADD CONSTRAINT model_credentials_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.model_registry
    ADD CONSTRAINT model_registry_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.monitors
    ADD CONSTRAINT monitors_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.oauth_flows
    ADD CONSTRAINT oauth_flows_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.org_ambient_flag
    ADD CONSTRAINT org_ambient_flag_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.participants
    ADD CONSTRAINT participants_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.persona_access
    ADD CONSTRAINT persona_access_granted_by_fkey FOREIGN KEY (tenant_id, granted_by) REFERENCES public.users(tenant_id, id);

ALTER TABLE ONLY public.persona_access
    ADD CONSTRAINT persona_access_persona_id_fkey FOREIGN KEY (tenant_id, persona_id) REFERENCES public.personas(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.persona_access
    ADD CONSTRAINT persona_access_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.persona_versions
    ADD CONSTRAINT persona_versions_edited_by_fkey FOREIGN KEY (tenant_id, edited_by) REFERENCES public.users(tenant_id, id);

ALTER TABLE ONLY public.persona_versions
    ADD CONSTRAINT persona_versions_persona_id_fkey FOREIGN KEY (tenant_id, persona_id) REFERENCES public.personas(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.persona_versions
    ADD CONSTRAINT persona_versions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_created_by_fkey FOREIGN KEY (tenant_id, created_by) REFERENCES public.users(tenant_id, id);

ALTER TABLE ONLY public.personas
    ADD CONSTRAINT personas_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.pinned_sessions
    ADD CONSTRAINT pinned_sessions_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.pinned_sessions
    ADD CONSTRAINT pinned_sessions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.porter_deploy_bodies
    ADD CONSTRAINT porter_deploy_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.process_sessions
    ADD CONSTRAINT process_sessions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.project_bot_map
    ADD CONSTRAINT project_bot_map_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.prompt_snapshots
    ADD CONSTRAINT prompt_snapshots_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_app_storage
    ADD CONSTRAINT render_app_storage_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_deploy_bodies
    ADD CONSTRAINT render_deploy_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_deploy_credentials
    ADD CONSTRAINT render_deploy_credentials_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_sandbox_bodies
    ADD CONSTRAINT render_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_sandbox_cleanup
    ADD CONSTRAINT render_sandbox_cleanup_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.render_scratch_bodies
    ADD CONSTRAINT render_scratch_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.run_activity
    ADD CONSTRAINT run_activity_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.run_signals
    ADD CONSTRAINT run_signals_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sandbox_defaults
    ADD CONSTRAINT sandbox_defaults_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sandbox_loads
    ADD CONSTRAINT sandbox_loads_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sandbox_resource_rollout
    ADD CONSTRAINT sandbox_resource_rollout_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sandbox_resources
    ADD CONSTRAINT sandbox_resources_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sandbox_routing
    ADD CONSTRAINT sandbox_routing_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.secret_drops
    ADD CONSTRAINT secret_drops_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.security_postures
    ADD CONSTRAINT security_postures_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.session_goals
    ADD CONSTRAINT session_goals_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_llm_requests
    ADD CONSTRAINT session_llm_requests_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_mailbox
    ADD CONSTRAINT session_mailbox_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_pins
    ADD CONSTRAINT session_pins_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_shares
    ADD CONSTRAINT session_shares_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_spend_days
    ADD CONSTRAINT session_spend_days_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.session_spend_dirty
    ADD CONSTRAINT session_spend_dirty_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sharing_postures
    ADD CONSTRAINT sharing_postures_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.skill_bundles
    ADD CONSTRAINT skill_bundles_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.skill_packs
    ADD CONSTRAINT skill_packs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_accounts
    ADD CONSTRAINT slack_accounts_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_emoji_catalog
    ADD CONSTRAINT slack_emoji_catalog_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_installation
    ADD CONSTRAINT slack_installation_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_session_status
    ADD CONSTRAINT slack_session_status_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_staged_envelopes
    ADD CONSTRAINT slack_staged_envelopes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.slack_task_acknowledgements
    ADD CONSTRAINT slack_task_acknowledgements_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.smolmachines_sandbox_bodies
    ADD CONSTRAINT smolmachines_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.soul_configs
    ADD CONSTRAINT soul_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.soul_history
    ADD CONSTRAINT soul_history_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.spend_limit_configs
    ADD CONSTRAINT spend_limit_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.sprites_initialization
    ADD CONSTRAINT sprites_initialization_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.suggested_activity_profiles
    ADD CONSTRAINT suggested_activity_profiles_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.superserve_sandbox_bodies
    ADD CONSTRAINT superserve_sandbox_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.swarms
    ADD CONSTRAINT swarms_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_team_id_fkey FOREIGN KEY (tenant_id, team_id) REFERENCES public.teams(tenant_id, team_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_team_id_fkey FOREIGN KEY (tenant_id, team_id) REFERENCES public.teams(tenant_id, team_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.tenant_external_orgs
    ADD CONSTRAINT tenant_external_orgs_tenant_fkey FOREIGN KEY (tenant) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.todo_profiles
    ADD CONSTRAINT todo_profiles_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.user_links
    ADD CONSTRAINT user_links_linked_by_fkey FOREIGN KEY (tenant_id, linked_by) REFERENCES public.users(tenant_id, id) ON DELETE SET NULL (linked_by);

ALTER TABLE ONLY public.user_links
    ADD CONSTRAINT user_links_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.user_links
    ADD CONSTRAINT user_links_user_id_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES public.users(tenant_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_offboarded_by_fkey FOREIGN KEY (tenant_id, offboarded_by) REFERENCES public.users(tenant_id, id) ON DELETE SET NULL (offboarded_by);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_primary_alias_link FOREIGN KEY (tenant_id, id, primary_alias) REFERENCES public.user_links(tenant_id, user_id, alias_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.web_activity
    ADD CONSTRAINT web_activity_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.web_ui_state
    ADD CONSTRAINT web_ui_state_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.webhook_history
    ADD CONSTRAINT webhook_history_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE ONLY public.webui_model_configs
    ADD CONSTRAINT webui_model_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

ALTER TABLE public.ack_emoji ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.ack_emoji_picks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.acl_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.acl_grants_version ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.activity_seeds_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.admin_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.ambient_judgments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.apns_devices ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.app_hosts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.app_page_views ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.app_pins ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.approval_grant_modes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.approval_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.approvals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.auto_pilot_reviews ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.aws_deploy_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.aws_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.base_model_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.blobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.branding_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.browse_max_steps_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.browser_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.budget_spend ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_header_pin_flag ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_policy ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_policy_history ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.channel_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.command_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.composio_returns ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.connector_clients ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.consent_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.context_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.credential_daily_calls ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.credential_usage ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.cron_fires ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.crons ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.custom_model_providers ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deactivated_principals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.decision_providers ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.decision_rules ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deploy_git_repos ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployment_access ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployment_drafts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployment_identity ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployment_thumbnails ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_channel_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_channels ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_group_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_groups ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_meta ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.directory_sync ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.do_managed_agents_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.durable_map_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.e2b_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.egress_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.egress_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.environment_attachments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.environments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.error_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.external_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.external_slack_participants_flag ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.feature_flags ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.file_artifact_deletions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.file_artifacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.file_uploads ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.fly_deploy_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.idempotency ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.individual_model_auth_flag ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.interactive_fast_mode_flag ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.keychain_asks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.keychain_credentials ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.keychain_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.llm_prompt_envelopes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loop_ingress ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loop_ingress_deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loop_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loop_outputs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loop_ship_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.loops ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.mcp_servers ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.meetings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.memory_facts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.memory_registry ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.memory_tidy_profiles ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.modal_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.model_credentials ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.model_registry ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.monitors ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.oauth_flows ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.org_ambient_flag ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.participants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.persona_access ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.persona_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.personas ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.pinned_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.porter_deploy_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.process_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_bot_map ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.prompt_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_app_storage ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_deploy_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_deploy_credentials ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_sandbox_cleanup ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.render_scratch_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.run_activity ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.run_signals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sandbox_defaults ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sandbox_loads ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sandbox_resource_rollout ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sandbox_resources ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sandbox_routing ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.secret_drops ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.security_postures ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_goals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_llm_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_mailbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_pins ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_shares ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_spend_days ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_spend_dirty ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sharing_postures ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.skill_bundles ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.skill_packs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.skills ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_accounts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_emoji_catalog ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_installation ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_session_status ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_staged_envelopes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slack_task_acknowledgements ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.smolmachines_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.soul_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.soul_history ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.spend_limit_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sprites_initialization ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.suggested_activity_profiles ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.superserve_sandbox_bodies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.swarms ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_rooms ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.teams ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.tenant_external_orgs ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.ack_emoji USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.ack_emoji_picks USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.acl_grants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.acl_grants_version USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.activity_seeds_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.admin_grants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.ambient_judgments USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.apns_devices USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.app_page_views USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.app_pins USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.approval_grant_modes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.approval_grants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.approvals USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.audit_log USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.auto_pilot_reviews USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.aws_deploy_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.aws_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.base_model_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.blobs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.branding_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.browse_max_steps_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.browser_sessions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.budget_spend USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_files USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_header_pin_flag USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_messages USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_policy USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_policy_history USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.channel_state USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.command_policies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.composio_returns USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.connector_clients USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.consent_links USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.context_requests USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.credential_daily_calls USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.credential_usage USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.cron_fires USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.crons USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.custom_model_providers USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deactivated_principals USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.decision_providers USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.decision_rules USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deliveries USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deploy_git_repos USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deployment_access USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deployment_drafts USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deployment_identity USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deployment_thumbnails USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.deployments USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_channel_members USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_channels USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_group_members USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_groups USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_members USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_meta USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.directory_sync USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.do_managed_agents_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.durable_map_versions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.e2b_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.egress_events USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.egress_policies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.environment_attachments USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.environments USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.error_events USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.external_members USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.external_slack_participants_flag USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.feature_flags USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.file_artifact_deletions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.file_artifacts USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.file_uploads USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.fly_deploy_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.idempotency USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.individual_model_auth_flag USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.interactive_fast_mode_flag USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.items USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.keychain_asks USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.keychain_credentials USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.keychain_grants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.llm_prompt_envelopes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loop_ingress USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loop_ingress_deliveries USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loop_items USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loop_outputs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loop_ship_grants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.loops USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.mcp_servers USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.meetings USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.memory_facts USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.memory_registry USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.memory_tidy_profiles USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.modal_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.model_credentials USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.model_registry USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.monitors USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.oauth_flows USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.org_ambient_flag USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.participants USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.persona_access USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.persona_versions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.personas USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.pinned_sessions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.porter_deploy_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.process_sessions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.project_bot_map USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.projects USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.prompt_snapshots USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_app_storage USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_deploy_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_deploy_credentials USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_sandbox_cleanup USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.render_scratch_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.run_activity USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.run_signals USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.runs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sandbox_defaults USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sandbox_loads USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sandbox_resource_rollout USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sandbox_resources USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sandbox_routing USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.secret_drops USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.security_postures USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_goals USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_llm_requests USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_mailbox USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_pins USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_shares USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_spend_days USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.session_spend_dirty USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sessions USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sharing_postures USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.skill_bundles USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.skill_packs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.skills USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_accounts USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_emoji_catalog USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_installation USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_session_status USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_staged_envelopes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.slack_task_acknowledgements USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.smolmachines_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.soul_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.soul_history USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.spend_limit_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.sprites_initialization USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.suggested_activity_profiles USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.superserve_sandbox_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.swarms USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.team_members USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.team_rooms USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.teams USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.tenants FOR SELECT USING ((id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.todo_profiles USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.user_links USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.users USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.web_activity USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.web_ui_state USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.webhook_history USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.webhooks USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE POLICY tenant_isolation ON public.webui_model_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.todo_profiles ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.user_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.web_activity ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.web_ui_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_history ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webhooks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.webui_model_configs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.qm_migrate_projects_to_bots(p_tenant_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION public.qm_self_serve_provisioned(tenant uuid, key text) FROM PUBLIC;

REVOKE ALL ON FUNCTION public.qm_self_serve_tenant(issuer text, org text, brand text) FROM PUBLIC;

INSERT INTO public.tenants DEFAULT VALUES;
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0001-mark-earlier-links', 'a6a108bdf7d224393a5fa175ff5416e14e22303e3d76503d8559ac96f145425f');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0002-app-pins', 'ad02acf9be149621f4205af894072d9d616fc41aa8cc3095e8984ffab784134a');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0003-fire-and-forget-sessions', 'a1984bed5933b7949874a437197a897f0116d754e5d555987cd78040e072fe24');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0004-own-chats-by-user-activity', 'd5fab192c10d7cc036ee7d554fc377e71af0c02e57fd6664d9e9b7c5dd901e0b');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0005-participants-pinned-or-archived', 'ca0fd49fe2102bba61255c784738e75df10c4de5860cdc7d7db774a21272d47e');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0006-deployment-thumbnails', '8e5b6c841575bf3f7af210e309d10be0e11f203e247511e8175181b1699e7a94');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0007-run-signal-replay-outcome', '5d1b2e5b746340169af76adb0189b25d40f137792580d23b016ae8f7241634ba');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0008-persona-slack-app-id-from-bot-token', '5a6e509958684fb854c920b8aae95b2f7dc8b402bee04fb1c2fc7208fd88db86');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0009-trigger-bots-by-id', 'ecc275f9d59c55a78d511bfdca34efeb0398d6aa57d53cb9d450c1a4d0cfe813');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0010-channel-bots-index', 'cb4124e6ddaae703694d10a098a21e614f0f6f0f897ef8244b2d051e58434a22');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0011-apns-devices', '67d4061b7a1df7185c13be039ff88e2bb0ba66bde0e19e7150d0a8da01d3229b');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0012-directory-groups-observed-at', '1181e1e64871654c7afecf06a547141edc04f46bea9a2f9540fd1435eecdcce8');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0013-directory-channel-members-principal', '4ce8ab998ed61ec8cb2db291bf7c758e5e3c389234abaf3bb072276e7121ce69');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0014-pg-trgm', '1f7309074c0c2a1a618f6d18c5c647a2d87a40c89d4617534f402646f556f508');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0015-audit-log-resource-trgm', '6813bd2df2196eb260b01661bd54ff72494188a19d29fdcdfce8b573c3882e78');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0016-drop-partner-chat-account', '5ed2e71dda1705ad3086b8a3ee1b911b58def078060520a8e2b344a14f8e8c53');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0017-web-activity', 'ff854f9f7a3accc6077391ff9fe85b7242468de4da46c61a8680917c8b33b731');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0018-delete-stale-catalog-skill-copies', 'fa24b52d9df80b1231c43e3cf2cba9ca189036a98d4709c666bd8e209c3afb7d');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0019-meetings', '9a01256c92df0fd1e91b42926426c0f2b44065738c3000977b31a0acf9d0efb9');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0020-meeting-check-in-slot', 'fd2dec2d1d16e7d28ec2da6b173ce31b5a4b0e2aacf8e1c1faea7f600b758d71');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0021-meeting-opt-in-sharing', 'bfd673c6c10247405fcfe1dce8a8ba532810cd5553cda97de299ccbc8d28c332');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0022-deliveries-message-ts-index', '1445b3321353095c53e1e3d7cc339791036ca2efced977adea5f932525e65b40');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0023-message-edits', 'a5193514fa150f7420c54e7bc81595f15d94ff6ea252afd3ab585edb6e0d3233');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0024-validate-items-target-seq-kind', '38dd0a8303ce8d6903e72d1055bc861d1a35501f86dd994acef5b73661bbf0b8');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0025-items-target-seq-index', 'ac464d7027d2f9475f5bb6972c9032559a51164e2e7be5a3872822f1846a4d14');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0026-todo-profiles', '445d938fca30f0354267978ccc55783db17ed600adc9f222175546b11dcee5f6');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0027-participants-archived-index', '6f28c4bfdcade482369932f326187efcfe4971a197ca3eed8d78d0363215cf14');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0028-pinned-sessions', 'c96549fd5e1bafbaf5a91ff193a8439a2a9313fc55ed5b9c2fd8cba4086ec449');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0029-auto-pilot-reviews', '2b85196531b84e2ce343e05276305c386cb2991fa93aad54dc147c19406a17cc');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0030-migrate-projects-to-bots', '30fb9b6b664159b4fdb57ef212c0f20da7e278eef3476655c3b65d8d4b630951');
