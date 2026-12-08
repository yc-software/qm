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

CREATE FUNCTION public.claim_held_pushes() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM held_pushes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE FUNCTION public.claim_held_pushes_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'held_pushes'::text FROM held_pushes WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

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
ALTER TABLE ONLY public.ack_emoji ALTER COLUMN id SET (pg_attver=27235936);
ALTER TABLE ONLY public.ack_emoji ALTER COLUMN json SET (pg_attver=27235936);
ALTER TABLE ONLY public.ack_emoji ALTER COLUMN tenant_id SET (pg_attver=27235936);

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
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN id SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN org_id SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN surface SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN channel SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN ts SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN outcome SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN picked SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN icon SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN message SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN candidates SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN model SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN latency_ms SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN created_at SET (pg_attver=27250784);
ALTER TABLE ONLY public.ack_emoji_picks ALTER COLUMN tenant_id SET (pg_attver=27250784);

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
ALTER TABLE ONLY public.acl_grants ALTER COLUMN owner_scope_id SET (pg_attver=27269912);
ALTER TABLE ONLY public.acl_grants ALTER COLUMN path SET (pg_attver=27269912);
ALTER TABLE ONLY public.acl_grants ALTER COLUMN grantee_scope_id SET (pg_attver=27269912);
ALTER TABLE ONLY public.acl_grants ALTER COLUMN permission SET (pg_attver=27269912);
ALTER TABLE ONLY public.acl_grants ALTER COLUMN granted_by SET (pg_attver=27269912);
ALTER TABLE ONLY public.acl_grants ALTER COLUMN tenant_id SET (pg_attver=27269912);

CREATE TABLE public.acl_grants_version (
    only_row boolean DEFAULT true NOT NULL,
    v bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT acl_grants_version_only_row_check CHECK (only_row)
);
ALTER TABLE ONLY public.acl_grants_version ALTER COLUMN only_row SET (pg_attver=27281992);
ALTER TABLE ONLY public.acl_grants_version ALTER COLUMN v SET (pg_attver=27281992);
ALTER TABLE ONLY public.acl_grants_version ALTER COLUMN tenant_id SET (pg_attver=27281992);

CREATE TABLE public.activity_seeds_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.activity_seeds_configs ALTER COLUMN id SET (pg_attver=27289752);
ALTER TABLE ONLY public.activity_seeds_configs ALTER COLUMN json SET (pg_attver=27289752);
ALTER TABLE ONLY public.activity_seeds_configs ALTER COLUMN tenant_id SET (pg_attver=27289752);

CREATE TABLE public.admin_grants (
    principal_id text NOT NULL,
    scope_id text NOT NULL,
    role text NOT NULL,
    granted_by text,
    created_at bigint,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN principal_id SET (pg_attver=27300856);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN scope_id SET (pg_attver=27300856);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN role SET (pg_attver=27300856);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN granted_by SET (pg_attver=27300856);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN created_at SET (pg_attver=27300856);
ALTER TABLE ONLY public.admin_grants ALTER COLUMN tenant_id SET (pg_attver=27300856);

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
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN id SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN org_id SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN surface SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN container SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN decision SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN reason SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN asked_by SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN prompt SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN model SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN latency_ms SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN ts_from SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN ts_to SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN created_at SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN tenant_id SET (pg_attver=27312928);
ALTER TABLE ONLY public.ambient_judgments ALTER COLUMN start_error SET (pg_attver=27312928);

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
ALTER TABLE ONLY public.apns_devices ALTER COLUMN id SET (pg_attver=27331656);
ALTER TABLE ONLY public.apns_devices ALTER COLUMN json SET (pg_attver=27331656);
ALTER TABLE ONLY public.apns_devices ALTER COLUMN tenant_id SET (pg_attver=27331656);

CREATE TABLE public.app_hosts (
    label text NOT NULL,
    tenant uuid NOT NULL,
    deployment_id text NOT NULL
);
ALTER TABLE ONLY public.app_hosts ALTER COLUMN label SET (pg_attver=27342784);
ALTER TABLE ONLY public.app_hosts ALTER COLUMN tenant SET (pg_attver=27342784);
ALTER TABLE ONLY public.app_hosts ALTER COLUMN deployment_id SET (pg_attver=27342784);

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
ALTER TABLE ONLY public.app_page_views ALTER COLUMN id SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN deployment_id SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN version SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN viewer SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN auth_mode SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN at SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN path SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN ip SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN user_agent SET (pg_attver=27353824);
ALTER TABLE ONLY public.app_page_views ALTER COLUMN tenant_id SET (pg_attver=27353824);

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
ALTER TABLE ONLY public.app_pins ALTER COLUMN id SET (pg_attver=27375544);
ALTER TABLE ONLY public.app_pins ALTER COLUMN json SET (pg_attver=27375544);
ALTER TABLE ONLY public.app_pins ALTER COLUMN tenant_id SET (pg_attver=27375544);

CREATE TABLE public.approval_grant_modes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.approval_grant_modes ALTER COLUMN id SET (pg_attver=27386696);
ALTER TABLE ONLY public.approval_grant_modes ALTER COLUMN json SET (pg_attver=27386696);
ALTER TABLE ONLY public.approval_grant_modes ALTER COLUMN tenant_id SET (pg_attver=27386696);

CREATE TABLE public.approval_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.approval_grants ALTER COLUMN id SET (pg_attver=27397848);
ALTER TABLE ONLY public.approval_grants ALTER COLUMN json SET (pg_attver=27397848);
ALTER TABLE ONLY public.approval_grants ALTER COLUMN tenant_id SET (pg_attver=27397848);

CREATE TABLE public.approvals (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.approvals ALTER COLUMN id SET (pg_attver=27409760);
ALTER TABLE ONLY public.approvals ALTER COLUMN json SET (pg_attver=27409760);
ALTER TABLE ONLY public.approvals ALTER COLUMN tenant_id SET (pg_attver=27409760);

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
ALTER TABLE ONLY public.audit_log ALTER COLUMN id SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN at SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN principal_id SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN action SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN resource SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN scope_label SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN status SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN detail SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN idempotency_key SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN tenant_id SET (pg_attver=27421264);
ALTER TABLE ONLY public.audit_log ALTER COLUMN impersonated_by SET (pg_attver=27421264);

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
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN token_hash SET (pg_attver=27438720);
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN email SET (pg_attver=27438720);
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN authenticated_at SET (pg_attver=27438720);
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN expires_at SET (pg_attver=27438720);
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN absolute_expires_at SET (pg_attver=27438720);
ALTER TABLE ONLY public.auth_broker_sessions ALTER COLUMN idle_seconds SET (pg_attver=27438720);

CREATE TABLE public.auto_pilot_reviews (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.auto_pilot_reviews ALTER COLUMN id SET (pg_attver=27450600);
ALTER TABLE ONLY public.auto_pilot_reviews ALTER COLUMN json SET (pg_attver=27450600);
ALTER TABLE ONLY public.auto_pilot_reviews ALTER COLUMN tenant_id SET (pg_attver=27450600);

CREATE TABLE public.aws_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.aws_deploy_bodies ALTER COLUMN id SET (pg_attver=27461728);
ALTER TABLE ONLY public.aws_deploy_bodies ALTER COLUMN json SET (pg_attver=27461728);
ALTER TABLE ONLY public.aws_deploy_bodies ALTER COLUMN tenant_id SET (pg_attver=27461728);

CREATE TABLE public.aws_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.aws_sandbox_bodies ALTER COLUMN id SET (pg_attver=27472832);
ALTER TABLE ONLY public.aws_sandbox_bodies ALTER COLUMN json SET (pg_attver=27472832);
ALTER TABLE ONLY public.aws_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=27472832);

CREATE TABLE public.base_model_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.base_model_configs ALTER COLUMN id SET (pg_attver=27483984);
ALTER TABLE ONLY public.base_model_configs ALTER COLUMN json SET (pg_attver=27483984);
ALTER TABLE ONLY public.base_model_configs ALTER COLUMN tenant_id SET (pg_attver=27483984);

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
ALTER TABLE ONLY public.blobs ALTER COLUMN tenant_id SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN sha256 SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN size SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN mime SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN storage_key SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN created_at SET (pg_attver=27495088);
ALTER TABLE ONLY public.blobs ALTER COLUMN expires_at SET (pg_attver=27495088);

CREATE TABLE public.branding_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.branding_configs ALTER COLUMN id SET (pg_attver=27513424);
ALTER TABLE ONLY public.branding_configs ALTER COLUMN json SET (pg_attver=27513424);
ALTER TABLE ONLY public.branding_configs ALTER COLUMN tenant_id SET (pg_attver=27513424);

CREATE TABLE public.browse_max_steps_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.browse_max_steps_configs ALTER COLUMN id SET (pg_attver=27524552);
ALTER TABLE ONLY public.browse_max_steps_configs ALTER COLUMN json SET (pg_attver=27524552);
ALTER TABLE ONLY public.browse_max_steps_configs ALTER COLUMN tenant_id SET (pg_attver=27524552);

CREATE TABLE public.browser_sessions (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.browser_sessions ALTER COLUMN id SET (pg_attver=27535672);
ALTER TABLE ONLY public.browser_sessions ALTER COLUMN json SET (pg_attver=27535672);
ALTER TABLE ONLY public.browser_sessions ALTER COLUMN tenant_id SET (pg_attver=27535672);

CREATE TABLE public.budget_spend (
    id bigint NOT NULL,
    principal_id text NOT NULL,
    at bigint NOT NULL,
    usd double precision NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.budget_spend ALTER COLUMN id SET (pg_attver=27546776);
ALTER TABLE ONLY public.budget_spend ALTER COLUMN principal_id SET (pg_attver=27546776);
ALTER TABLE ONLY public.budget_spend ALTER COLUMN at SET (pg_attver=27546776);
ALTER TABLE ONLY public.budget_spend ALTER COLUMN usd SET (pg_attver=27546776);
ALTER TABLE ONLY public.budget_spend ALTER COLUMN tenant_id SET (pg_attver=27546776);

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
ALTER TABLE ONLY public.channel_files ALTER COLUMN org_id SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN container SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN ts SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN file_id SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN name SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN mimetype SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN created_at SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN title SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN size SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN surface SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN account SET (pg_attver=27563896);
ALTER TABLE ONLY public.channel_files ALTER COLUMN tenant_id SET (pg_attver=27563896);

CREATE TABLE public.channel_header_pin_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.channel_header_pin_flag ALTER COLUMN id SET (pg_attver=27579232);
ALTER TABLE ONLY public.channel_header_pin_flag ALTER COLUMN json SET (pg_attver=27579232);
ALTER TABLE ONLY public.channel_header_pin_flag ALTER COLUMN tenant_id SET (pg_attver=27579232);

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
ALTER TABLE ONLY public.channel_messages ALTER COLUMN org_id SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN container SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN ts SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN sub SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN author_id SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN author_name SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN text SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN mentions SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN self SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN bot SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN mentions_self SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN edited_at SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN deleted SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN created_at SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN handled SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN tsv SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN deleted_at SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN broadcast SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN subtype SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN bot_id SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN raw SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN surface SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN account SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN tenant_id SET (pg_attver=27590768);
ALTER TABLE ONLY public.channel_messages ALTER COLUMN ambient_claimed SET (pg_attver=27590768);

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
ALTER TABLE ONLY public.channel_policy ALTER COLUMN org_id SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN container SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN orders SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN bots SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN set_by SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN updated_at SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN ambient_enabled SET (pg_attver=27621128);
ALTER TABLE ONLY public.channel_policy ALTER COLUMN tenant_id SET (pg_attver=27621128);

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
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN id SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN org_id SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN container SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN orders SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN set_by SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN session_id SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN created_at SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN bots SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN ambient_enabled SET (pg_attver=27635176);
ALTER TABLE ONLY public.channel_policy_history ALTER COLUMN tenant_id SET (pg_attver=27635176);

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
ALTER TABLE ONLY public.channel_state ALTER COLUMN org_id SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN container SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN last_ts SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN oldest_ts SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN name SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN kind SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN members SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN updated_at SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN surface SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN account SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN tenant_id SET (pg_attver=27656144);
ALTER TABLE ONLY public.channel_state ALTER COLUMN source SET (pg_attver=27656144);

CREATE TABLE public.command_policies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.command_policies ALTER COLUMN id SET (pg_attver=27673248);
ALTER TABLE ONLY public.command_policies ALTER COLUMN json SET (pg_attver=27673248);
ALTER TABLE ONLY public.command_policies ALTER COLUMN tenant_id SET (pg_attver=27673248);

CREATE TABLE public.composio_returns (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.composio_returns ALTER COLUMN id SET (pg_attver=27684352);
ALTER TABLE ONLY public.composio_returns ALTER COLUMN json SET (pg_attver=27684352);
ALTER TABLE ONLY public.composio_returns ALTER COLUMN tenant_id SET (pg_attver=27684352);

CREATE TABLE public.connector_clients (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.connector_clients ALTER COLUMN id SET (pg_attver=27695856);
ALTER TABLE ONLY public.connector_clients ALTER COLUMN json SET (pg_attver=27695856);
ALTER TABLE ONLY public.connector_clients ALTER COLUMN tenant_id SET (pg_attver=27695856);

CREATE TABLE public.consent_links (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.consent_links ALTER COLUMN id SET (pg_attver=27707816);
ALTER TABLE ONLY public.consent_links ALTER COLUMN json SET (pg_attver=27707816);
ALTER TABLE ONLY public.consent_links ALTER COLUMN tenant_id SET (pg_attver=27707816);

CREATE TABLE public.context_requests (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.context_requests ALTER COLUMN id SET (pg_attver=27723160);
ALTER TABLE ONLY public.context_requests ALTER COLUMN json SET (pg_attver=27723160);
ALTER TABLE ONLY public.context_requests ALTER COLUMN tenant_id SET (pg_attver=27723160);

CREATE TABLE public.credential_daily_calls (
    slug text NOT NULL,
    day bigint NOT NULL,
    sent integer NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.credential_daily_calls ALTER COLUMN slug SET (pg_attver=27734912);
ALTER TABLE ONLY public.credential_daily_calls ALTER COLUMN day SET (pg_attver=27734912);
ALTER TABLE ONLY public.credential_daily_calls ALTER COLUMN sent SET (pg_attver=27734912);
ALTER TABLE ONLY public.credential_daily_calls ALTER COLUMN tenant_id SET (pg_attver=27734912);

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
ALTER TABLE ONLY public.credential_usage ALTER COLUMN id SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN ts SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN slug SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN host SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN status SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN upstream_status SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN scope_label SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN principal_id SET (pg_attver=27746440);
ALTER TABLE ONLY public.credential_usage ALTER COLUMN tenant_id SET (pg_attver=27746440);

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
ALTER TABLE ONLY public.cron_fires ALTER COLUMN cron_id SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN fire_key SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN thread_ref SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN session_id SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN fired_at SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN scheduled_at SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN ended_at SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN status SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN note SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN reply SET (pg_attver=27763232);
ALTER TABLE ONLY public.cron_fires ALTER COLUMN tenant_id SET (pg_attver=27763232);

CREATE TABLE public.crons (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.crons ALTER COLUMN id SET (pg_attver=27781824);
ALTER TABLE ONLY public.crons ALTER COLUMN json SET (pg_attver=27781824);
ALTER TABLE ONLY public.crons ALTER COLUMN tenant_id SET (pg_attver=27781824);

CREATE TABLE public.custom_model_providers (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.custom_model_providers ALTER COLUMN id SET (pg_attver=27793024);
ALTER TABLE ONLY public.custom_model_providers ALTER COLUMN json SET (pg_attver=27793024);
ALTER TABLE ONLY public.custom_model_providers ALTER COLUMN tenant_id SET (pg_attver=27793024);

CREATE TABLE public.deactivated_principals (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deactivated_principals ALTER COLUMN id SET (pg_attver=27807944);
ALTER TABLE ONLY public.deactivated_principals ALTER COLUMN json SET (pg_attver=27807944);
ALTER TABLE ONLY public.deactivated_principals ALTER COLUMN tenant_id SET (pg_attver=27807944);

CREATE TABLE public.decision_providers (
    provider_id text NOT NULL,
    protocol text NOT NULL,
    base_url text,
    credential text,
    updated_by text NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN provider_id SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN protocol SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN base_url SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN credential SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN updated_by SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN updated_at SET (pg_attver=27819984);
ALTER TABLE ONLY public.decision_providers ALTER COLUMN tenant_id SET (pg_attver=27819984);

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
ALTER TABLE ONLY public.decision_rules ALTER COLUMN rule_id SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN hook SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN question SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN options SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN provider_id SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN model SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN mode SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN on_error SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN updated_by SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN updated_at SET (pg_attver=27832352);
ALTER TABLE ONLY public.decision_rules ALTER COLUMN tenant_id SET (pg_attver=27832352);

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
ALTER TABLE ONLY public.deliveries ALTER COLUMN id SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN idempotency_key SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN destination SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN text SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN created_at SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN delivered_at SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN attachments SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN provenance SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN recipient_thread_ref SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN shadow SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN deliver_latency_ms SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN slack_api_ms SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN claim_expires_at SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN expired_at SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN source_cron_id SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN failed_reason SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN tenant_id SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN message_ts SET (pg_attver=27848824);
ALTER TABLE ONLY public.deliveries ALTER COLUMN seq SET (pg_attver=27848824);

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
ALTER TABLE ONLY public.deploy_git_repos ALTER COLUMN id SET (pg_attver=27870560);
ALTER TABLE ONLY public.deploy_git_repos ALTER COLUMN json SET (pg_attver=27870560);
ALTER TABLE ONLY public.deploy_git_repos ALTER COLUMN tenant_id SET (pg_attver=27870560);

CREATE TABLE public.deployment_access (
    id text NOT NULL,
    last_access_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deployment_access ALTER COLUMN id SET (pg_attver=27881712);
ALTER TABLE ONLY public.deployment_access ALTER COLUMN last_access_at SET (pg_attver=27881712);
ALTER TABLE ONLY public.deployment_access ALTER COLUMN tenant_id SET (pg_attver=27881712);

CREATE TABLE public.deployment_drafts (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deployment_drafts ALTER COLUMN id SET (pg_attver=27892816);
ALTER TABLE ONLY public.deployment_drafts ALTER COLUMN json SET (pg_attver=27892816);
ALTER TABLE ONLY public.deployment_drafts ALTER COLUMN tenant_id SET (pg_attver=27892816);

CREATE TABLE public.deployment_identity (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deployment_identity ALTER COLUMN id SET (pg_attver=27903952);
ALTER TABLE ONLY public.deployment_identity ALTER COLUMN json SET (pg_attver=27903952);
ALTER TABLE ONLY public.deployment_identity ALTER COLUMN tenant_id SET (pg_attver=27903952);

CREATE TABLE public.deployment_layer (
    id text NOT NULL,
    json jsonb NOT NULL
);
ALTER TABLE ONLY public.deployment_layer ALTER COLUMN id SET (pg_attver=27915408);
ALTER TABLE ONLY public.deployment_layer ALTER COLUMN json SET (pg_attver=27915408);

CREATE TABLE public.deployment_thumbnails (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deployment_thumbnails ALTER COLUMN id SET (pg_attver=27925336);
ALTER TABLE ONLY public.deployment_thumbnails ALTER COLUMN json SET (pg_attver=27925336);
ALTER TABLE ONLY public.deployment_thumbnails ALTER COLUMN tenant_id SET (pg_attver=27925336);

CREATE TABLE public.deployments (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.deployments ALTER COLUMN id SET (pg_attver=27936448);
ALTER TABLE ONLY public.deployments ALTER COLUMN json SET (pg_attver=27936448);
ALTER TABLE ONLY public.deployments ALTER COLUMN tenant_id SET (pg_attver=27936448);

CREATE TABLE public.directory_channel_members (
    org_id text NOT NULL,
    channel_id text NOT NULL,
    principal_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.directory_channel_members ALTER COLUMN org_id SET (pg_attver=27947568);
ALTER TABLE ONLY public.directory_channel_members ALTER COLUMN channel_id SET (pg_attver=27947568);
ALTER TABLE ONLY public.directory_channel_members ALTER COLUMN principal_id SET (pg_attver=27947568);
ALTER TABLE ONLY public.directory_channel_members ALTER COLUMN tenant_id SET (pg_attver=27947568);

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
ALTER TABLE ONLY public.directory_channels ALTER COLUMN org_id SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN channel_id SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN name SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN name_lc SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN is_private SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN is_external SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN roster_known SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN observed_at SET (pg_attver=27959000);
ALTER TABLE ONLY public.directory_channels ALTER COLUMN tenant_id SET (pg_attver=27959000);

CREATE TABLE public.directory_group_members (
    org_id text NOT NULL,
    group_id text NOT NULL,
    principal_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.directory_group_members ALTER COLUMN org_id SET (pg_attver=27975936);
ALTER TABLE ONLY public.directory_group_members ALTER COLUMN group_id SET (pg_attver=27975936);
ALTER TABLE ONLY public.directory_group_members ALTER COLUMN principal_id SET (pg_attver=27975936);
ALTER TABLE ONLY public.directory_group_members ALTER COLUMN tenant_id SET (pg_attver=27975936);

CREATE TABLE public.directory_groups (
    org_id text NOT NULL,
    group_id text NOT NULL,
    roster_known boolean DEFAULT false NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    surface text NOT NULL,
    observed_at bigint
);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN org_id SET (pg_attver=27991120);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN group_id SET (pg_attver=27991120);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN roster_known SET (pg_attver=27991120);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN tenant_id SET (pg_attver=27991120);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN surface SET (pg_attver=27991120);
ALTER TABLE ONLY public.directory_groups ALTER COLUMN observed_at SET (pg_attver=27991120);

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
ALTER TABLE ONLY public.directory_members ALTER COLUMN org_id SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN principal_id SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN display_name SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN display_name_lc SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN type SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN slack_id SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN avatar_url SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN tenant_id SET (pg_attver=28005504);
ALTER TABLE ONLY public.directory_members ALTER COLUMN is_bot SET (pg_attver=28005504);

CREATE TABLE public.directory_meta (
    org_id text NOT NULL,
    workspace_url text,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    app_icon_url text
);
ALTER TABLE ONLY public.directory_meta ALTER COLUMN org_id SET (pg_attver=28022472);
ALTER TABLE ONLY public.directory_meta ALTER COLUMN workspace_url SET (pg_attver=28022472);
ALTER TABLE ONLY public.directory_meta ALTER COLUMN updated_at SET (pg_attver=28022472);
ALTER TABLE ONLY public.directory_meta ALTER COLUMN tenant_id SET (pg_attver=28022472);
ALTER TABLE ONLY public.directory_meta ALTER COLUMN app_icon_url SET (pg_attver=28022472);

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
ALTER TABLE ONLY public.directory_sync ALTER COLUMN org_id SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN members_hash SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN channels_hash SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN groups_hash SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN updated_at SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN members_synced_at SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN channels_synced_at SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN groups_synced_at SET (pg_attver=28034696);
ALTER TABLE ONLY public.directory_sync ALTER COLUMN tenant_id SET (pg_attver=28034696);

CREATE TABLE public.do_managed_agents_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.do_managed_agents_sandbox_bodies ALTER COLUMN id SET (pg_attver=28047744);
ALTER TABLE ONLY public.do_managed_agents_sandbox_bodies ALTER COLUMN json SET (pg_attver=28047744);
ALTER TABLE ONLY public.do_managed_agents_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=28047744);

CREATE TABLE public.durable_map_versions (
    tbl text NOT NULL,
    v bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.durable_map_versions ALTER COLUMN tbl SET (pg_attver=28059240);
ALTER TABLE ONLY public.durable_map_versions ALTER COLUMN v SET (pg_attver=28059240);
ALTER TABLE ONLY public.durable_map_versions ALTER COLUMN tenant_id SET (pg_attver=28059240);

CREATE TABLE public.e2b_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.e2b_sandbox_bodies ALTER COLUMN id SET (pg_attver=28070392);
ALTER TABLE ONLY public.e2b_sandbox_bodies ALTER COLUMN json SET (pg_attver=28070392);
ALTER TABLE ONLY public.e2b_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=28070392);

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
ALTER TABLE ONLY public.egress_events ALTER COLUMN id SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN ts SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN source SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN host SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN allowed SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN scope_label SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN port SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN verdict SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN via SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN peer_ip SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN principal_id SET (pg_attver=28081560);
ALTER TABLE ONLY public.egress_events ALTER COLUMN tenant_id SET (pg_attver=28081560);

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
ALTER TABLE ONLY public.egress_policies ALTER COLUMN id SET (pg_attver=28107056);
ALTER TABLE ONLY public.egress_policies ALTER COLUMN json SET (pg_attver=28107056);
ALTER TABLE ONLY public.egress_policies ALTER COLUMN tenant_id SET (pg_attver=28107056);

CREATE TABLE public.environment_attachments (
    scope_id text NOT NULL,
    environment_id text NOT NULL,
    attached_by text NOT NULL,
    attached_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.environment_attachments ALTER COLUMN scope_id SET (pg_attver=28118528);
ALTER TABLE ONLY public.environment_attachments ALTER COLUMN environment_id SET (pg_attver=28118528);
ALTER TABLE ONLY public.environment_attachments ALTER COLUMN attached_by SET (pg_attver=28118528);
ALTER TABLE ONLY public.environment_attachments ALTER COLUMN attached_at SET (pg_attver=28118528);
ALTER TABLE ONLY public.environment_attachments ALTER COLUMN tenant_id SET (pg_attver=28118528);

CREATE TABLE public.environments (
    id text NOT NULL,
    org_id text NOT NULL,
    name text,
    owner_actor_id text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.environments ALTER COLUMN id SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN org_id SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN name SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN owner_actor_id SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN created_at SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN updated_at SET (pg_attver=28130264);
ALTER TABLE ONLY public.environments ALTER COLUMN tenant_id SET (pg_attver=28130264);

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
ALTER TABLE ONLY public.error_events ALTER COLUMN id SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN ts SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN scope_label SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN category SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN code SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN message SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN session_id SET (pg_attver=28143032);
ALTER TABLE ONLY public.error_events ALTER COLUMN tenant_id SET (pg_attver=28143032);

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
ALTER TABLE ONLY public.external_members ALTER COLUMN id SET (pg_attver=28160144);
ALTER TABLE ONLY public.external_members ALTER COLUMN json SET (pg_attver=28160144);
ALTER TABLE ONLY public.external_members ALTER COLUMN tenant_id SET (pg_attver=28160144);

CREATE TABLE public.external_slack_participants_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.external_slack_participants_flag ALTER COLUMN id SET (pg_attver=28171288);
ALTER TABLE ONLY public.external_slack_participants_flag ALTER COLUMN json SET (pg_attver=28171288);
ALTER TABLE ONLY public.external_slack_participants_flag ALTER COLUMN tenant_id SET (pg_attver=28171288);

CREATE TABLE public.feature_flags (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.feature_flags ALTER COLUMN id SET (pg_attver=28183240);
ALTER TABLE ONLY public.feature_flags ALTER COLUMN json SET (pg_attver=28183240);
ALTER TABLE ONLY public.feature_flags ALTER COLUMN tenant_id SET (pg_attver=28183240);

CREATE TABLE public.file_artifact_deletions (
    id text NOT NULL,
    deleted_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.file_artifact_deletions ALTER COLUMN id SET (pg_attver=28194768);
ALTER TABLE ONLY public.file_artifact_deletions ALTER COLUMN deleted_at SET (pg_attver=28194768);
ALTER TABLE ONLY public.file_artifact_deletions ALTER COLUMN tenant_id SET (pg_attver=28194768);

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
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN id SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN kind SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN owner_scope_id SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN path SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN name SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN mimetype SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN size_bytes SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN blob_key SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN sha256 SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN direction SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN created_by SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN created_in_scope SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN created_at SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN updated_at SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN enabled SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN source SET (pg_attver=28205896);
ALTER TABLE ONLY public.file_artifacts ALTER COLUMN tenant_id SET (pg_attver=28205896);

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
ALTER TABLE ONLY public.file_uploads ALTER COLUMN id SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN actor_id SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN state SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN size_bytes SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN expires_at SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN data SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN next_attempt_at SET (pg_attver=28224128);
ALTER TABLE ONLY public.file_uploads ALTER COLUMN tenant_id SET (pg_attver=28224128);

CREATE TABLE public.fly_deploy_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.fly_deploy_configs ALTER COLUMN id SET (pg_attver=28237592);
ALTER TABLE ONLY public.fly_deploy_configs ALTER COLUMN json SET (pg_attver=28237592);
ALTER TABLE ONLY public.fly_deploy_configs ALTER COLUMN tenant_id SET (pg_attver=28237592);

CREATE TABLE public.fly_deploy_ports (
    id text NOT NULL,
    json jsonb NOT NULL
);
ALTER TABLE ONLY public.fly_deploy_ports ALTER COLUMN id SET (pg_attver=28248712);
ALTER TABLE ONLY public.fly_deploy_ports ALTER COLUMN json SET (pg_attver=28248712);

CREATE TABLE public.fly_peer_claims (
    id text NOT NULL,
    json jsonb NOT NULL
);
ALTER TABLE ONLY public.fly_peer_claims ALTER COLUMN id SET (pg_attver=28258616);
ALTER TABLE ONLY public.fly_peer_claims ALTER COLUMN json SET (pg_attver=28258616);

CREATE TABLE public.held_pushes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.held_pushes ALTER COLUMN id SET (pg_attver=28269504);
ALTER TABLE ONLY public.held_pushes ALTER COLUMN json SET (pg_attver=28269504);
ALTER TABLE ONLY public.held_pushes ALTER COLUMN tenant_id SET (pg_attver=28269504);

CREATE TABLE public.idempotency (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.idempotency ALTER COLUMN id SET (pg_attver=28280616);
ALTER TABLE ONLY public.idempotency ALTER COLUMN json SET (pg_attver=28280616);
ALTER TABLE ONLY public.idempotency ALTER COLUMN tenant_id SET (pg_attver=28280616);

CREATE TABLE public.individual_model_auth_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.individual_model_auth_flag ALTER COLUMN id SET (pg_attver=28291744);
ALTER TABLE ONLY public.individual_model_auth_flag ALTER COLUMN json SET (pg_attver=28291744);
ALTER TABLE ONLY public.individual_model_auth_flag ALTER COLUMN tenant_id SET (pg_attver=28291744);

CREATE TABLE public.instance_heartbeats (
    instance_id text NOT NULL,
    build_sha text NOT NULL,
    started_at bigint NOT NULL,
    beat_at timestamp with time zone NOT NULL,
    running boolean DEFAULT false NOT NULL
);
ALTER TABLE ONLY public.instance_heartbeats ALTER COLUMN instance_id SET (pg_attver=28303768);
ALTER TABLE ONLY public.instance_heartbeats ALTER COLUMN build_sha SET (pg_attver=28303768);
ALTER TABLE ONLY public.instance_heartbeats ALTER COLUMN started_at SET (pg_attver=28303768);
ALTER TABLE ONLY public.instance_heartbeats ALTER COLUMN beat_at SET (pg_attver=28303768);
ALTER TABLE ONLY public.instance_heartbeats ALTER COLUMN running SET (pg_attver=28303768);

CREATE TABLE public.interactive_fast_mode_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.interactive_fast_mode_flag ALTER COLUMN id SET (pg_attver=28319464);
ALTER TABLE ONLY public.interactive_fast_mode_flag ALTER COLUMN json SET (pg_attver=28319464);
ALTER TABLE ONLY public.interactive_fast_mode_flag ALTER COLUMN tenant_id SET (pg_attver=28319464);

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
ALTER TABLE ONLY public.items ALTER COLUMN tenant_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN session_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN seq SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN turn_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN kind SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN author SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN call_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN elicit_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN wake_cause SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN error_code SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN text SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN tool SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN step SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN variant SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN is_error SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN hidden SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN external_id SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN through_seq SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN approved SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN blob_sha SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN search SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN body SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN created_at SET (pg_attver=28330920);
ALTER TABLE ONLY public.items ALTER COLUMN target_seq SET (pg_attver=28330920);

CREATE TABLE public.keychain_asks (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.keychain_asks ALTER COLUMN id SET (pg_attver=28409808);
ALTER TABLE ONLY public.keychain_asks ALTER COLUMN json SET (pg_attver=28409808);
ALTER TABLE ONLY public.keychain_asks ALTER COLUMN tenant_id SET (pg_attver=28409808);

CREATE TABLE public.keychain_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.keychain_credentials ALTER COLUMN id SET (pg_attver=28421032);
ALTER TABLE ONLY public.keychain_credentials ALTER COLUMN json SET (pg_attver=28421032);
ALTER TABLE ONLY public.keychain_credentials ALTER COLUMN tenant_id SET (pg_attver=28421032);

CREATE TABLE public.keychain_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.keychain_grants ALTER COLUMN id SET (pg_attver=28436072);
ALTER TABLE ONLY public.keychain_grants ALTER COLUMN json SET (pg_attver=28436072);
ALTER TABLE ONLY public.keychain_grants ALTER COLUMN tenant_id SET (pg_attver=28436072);

CREATE TABLE public.llm_prompt_envelopes (
    hash text NOT NULL,
    body text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.llm_prompt_envelopes ALTER COLUMN hash SET (pg_attver=28448072);
ALTER TABLE ONLY public.llm_prompt_envelopes ALTER COLUMN body SET (pg_attver=28448072);
ALTER TABLE ONLY public.llm_prompt_envelopes ALTER COLUMN created_at SET (pg_attver=28448072);
ALTER TABLE ONLY public.llm_prompt_envelopes ALTER COLUMN tenant_id SET (pg_attver=28448072);

CREATE TABLE public.loop_ingress (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loop_ingress ALTER COLUMN id SET (pg_attver=28459520);
ALTER TABLE ONLY public.loop_ingress ALTER COLUMN json SET (pg_attver=28459520);
ALTER TABLE ONLY public.loop_ingress ALTER COLUMN tenant_id SET (pg_attver=28459520);

CREATE TABLE public.loop_ingress_deliveries (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loop_ingress_deliveries ALTER COLUMN id SET (pg_attver=28471000);
ALTER TABLE ONLY public.loop_ingress_deliveries ALTER COLUMN json SET (pg_attver=28471000);
ALTER TABLE ONLY public.loop_ingress_deliveries ALTER COLUMN tenant_id SET (pg_attver=28471000);

CREATE TABLE public.loop_items (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loop_items ALTER COLUMN id SET (pg_attver=28482080);
ALTER TABLE ONLY public.loop_items ALTER COLUMN json SET (pg_attver=28482080);
ALTER TABLE ONLY public.loop_items ALTER COLUMN tenant_id SET (pg_attver=28482080);

CREATE TABLE public.loop_outputs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loop_outputs ALTER COLUMN id SET (pg_attver=28493208);
ALTER TABLE ONLY public.loop_outputs ALTER COLUMN json SET (pg_attver=28493208);
ALTER TABLE ONLY public.loop_outputs ALTER COLUMN tenant_id SET (pg_attver=28493208);

CREATE TABLE public.loop_ship_grants (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loop_ship_grants ALTER COLUMN id SET (pg_attver=28504312);
ALTER TABLE ONLY public.loop_ship_grants ALTER COLUMN json SET (pg_attver=28504312);
ALTER TABLE ONLY public.loop_ship_grants ALTER COLUMN tenant_id SET (pg_attver=28504312);

CREATE TABLE public.loops (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.loops ALTER COLUMN id SET (pg_attver=28517416);
ALTER TABLE ONLY public.loops ALTER COLUMN json SET (pg_attver=28517416);
ALTER TABLE ONLY public.loops ALTER COLUMN tenant_id SET (pg_attver=28517416);

CREATE TABLE public.mcp_servers (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.mcp_servers ALTER COLUMN id SET (pg_attver=28528912);
ALTER TABLE ONLY public.mcp_servers ALTER COLUMN json SET (pg_attver=28528912);
ALTER TABLE ONLY public.mcp_servers ALTER COLUMN tenant_id SET (pg_attver=28528912);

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
ALTER TABLE ONLY public.meetings ALTER COLUMN id SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN session_id SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN owner SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN app SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN timezone SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN started_at SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN last_seen_at SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN ended_at SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN calendar SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN start_run_id SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN stop_run_id SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN notes SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN tenant_id SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN check_in_slot SET (pg_attver=28539992);
ALTER TABLE ONLY public.meetings ALTER COLUMN shared_at SET (pg_attver=28539992);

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
ALTER TABLE ONLY public.memory_facts ALTER COLUMN id SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN scope_id SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN text SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN sensitivity SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN sources SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN source_unknown SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN author SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN created_at SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN updated_at SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN deleted_at SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN text_hash SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN tenant_id SET (pg_attver=28557288);
ALTER TABLE ONLY public.memory_facts ALTER COLUMN session_id SET (pg_attver=28557288);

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
ALTER TABLE ONLY public.memory_registry ALTER COLUMN id SET (pg_attver=28576056);
ALTER TABLE ONLY public.memory_registry ALTER COLUMN json SET (pg_attver=28576056);
ALTER TABLE ONLY public.memory_registry ALTER COLUMN tenant_id SET (pg_attver=28576056);

CREATE TABLE public.memory_tidy_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.memory_tidy_profiles ALTER COLUMN id SET (pg_attver=28587184);
ALTER TABLE ONLY public.memory_tidy_profiles ALTER COLUMN json SET (pg_attver=28587184);
ALTER TABLE ONLY public.memory_tidy_profiles ALTER COLUMN tenant_id SET (pg_attver=28587184);

CREATE TABLE public.modal_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.modal_sandbox_bodies ALTER COLUMN id SET (pg_attver=28598384);
ALTER TABLE ONLY public.modal_sandbox_bodies ALTER COLUMN json SET (pg_attver=28598384);
ALTER TABLE ONLY public.modal_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=28598384);

CREATE TABLE public.model_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.model_credentials ALTER COLUMN id SET (pg_attver=28609488);
ALTER TABLE ONLY public.model_credentials ALTER COLUMN json SET (pg_attver=28609488);
ALTER TABLE ONLY public.model_credentials ALTER COLUMN tenant_id SET (pg_attver=28609488);

CREATE TABLE public.model_registry (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.model_registry ALTER COLUMN id SET (pg_attver=28620592);
ALTER TABLE ONLY public.model_registry ALTER COLUMN json SET (pg_attver=28620592);
ALTER TABLE ONLY public.model_registry ALTER COLUMN tenant_id SET (pg_attver=28620592);

CREATE TABLE public.monitors (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.monitors ALTER COLUMN id SET (pg_attver=28632096);
ALTER TABLE ONLY public.monitors ALTER COLUMN json SET (pg_attver=28632096);
ALTER TABLE ONLY public.monitors ALTER COLUMN tenant_id SET (pg_attver=28632096);

CREATE TABLE public.oauth_flows (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.oauth_flows ALTER COLUMN id SET (pg_attver=28643944);
ALTER TABLE ONLY public.oauth_flows ALTER COLUMN json SET (pg_attver=28643944);
ALTER TABLE ONLY public.oauth_flows ALTER COLUMN tenant_id SET (pg_attver=28643944);

CREATE TABLE public.org_ambient_flag (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.org_ambient_flag ALTER COLUMN id SET (pg_attver=28656240);
ALTER TABLE ONLY public.org_ambient_flag ALTER COLUMN json SET (pg_attver=28656240);
ALTER TABLE ONLY public.org_ambient_flag ALTER COLUMN tenant_id SET (pg_attver=28656240);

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
ALTER TABLE ONLY public.participants ALTER COLUMN session_id SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN principal_id SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN title SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN archived SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN pinned SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN color SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN read_at SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN tenant_id SET (pg_attver=28667344);
ALTER TABLE ONLY public.participants ALTER COLUMN notified_at SET (pg_attver=28667344);

CREATE TABLE public.persona_access (
    persona_id text NOT NULL,
    grantee_scope_id text NOT NULL,
    role text NOT NULL,
    granted_by uuid NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    CONSTRAINT persona_access_ask_not_pinned CHECK ((NOT ((role = 'ask'::text) AND pinned))),
    CONSTRAINT persona_access_grantee_scope_id_check CHECK ((split_part(grantee_scope_id, ':'::text, 1) = ANY (ARRAY['personal'::text, 'team'::text, 'org'::text, 'channel'::text, 'group'::text]))),
    CONSTRAINT persona_access_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'write'::text, 'read'::text, 'ask'::text])))
);
ALTER TABLE ONLY public.persona_access ALTER COLUMN persona_id SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN grantee_scope_id SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN role SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN granted_by SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN granted_at SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN tenant_id SET (pg_attver=28681712);
ALTER TABLE ONLY public.persona_access ALTER COLUMN pinned SET (pg_attver=28681712);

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
ALTER TABLE ONLY public.persona_versions ALTER COLUMN persona_id SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN version SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN name SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN description SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN instructions SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN icon SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN restored_from SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN edited_by SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN edited_at SET (pg_attver=28700168);
ALTER TABLE ONLY public.persona_versions ALTER COLUMN tenant_id SET (pg_attver=28700168);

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
ALTER TABLE ONLY public.personas ALTER COLUMN id SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN name SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN description SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN instructions SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN icon SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN created_by SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN created_at SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN updated_at SET (pg_attver=28720512);
ALTER TABLE ONLY public.personas ALTER COLUMN tenant_id SET (pg_attver=28720512);

CREATE TABLE public.pinned_sessions (
    scope_id text NOT NULL,
    session_id text NOT NULL,
    pinned_by text NOT NULL,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT pinned_sessions_scope_id_check CHECK (((split_part(scope_id, ':'::text, 1) = ANY (ARRAY['personal'::text, 'channel'::text, 'team'::text, 'org'::text, 'group'::text, 'persona'::text])) AND (POSITION((':'::text) IN (scope_id)) > 0) AND (substr(scope_id, (POSITION((':'::text) IN (scope_id)) + 1)) <> ''::text)))
);
ALTER TABLE ONLY public.pinned_sessions ALTER COLUMN scope_id SET (pg_attver=28738008);
ALTER TABLE ONLY public.pinned_sessions ALTER COLUMN session_id SET (pg_attver=28738008);
ALTER TABLE ONLY public.pinned_sessions ALTER COLUMN pinned_by SET (pg_attver=28738008);
ALTER TABLE ONLY public.pinned_sessions ALTER COLUMN pinned_at SET (pg_attver=28738008);
ALTER TABLE ONLY public.pinned_sessions ALTER COLUMN tenant_id SET (pg_attver=28738008);

CREATE TABLE public.porter_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.porter_deploy_bodies ALTER COLUMN id SET (pg_attver=28752848);
ALTER TABLE ONLY public.porter_deploy_bodies ALTER COLUMN json SET (pg_attver=28752848);
ALTER TABLE ONLY public.porter_deploy_bodies ALTER COLUMN tenant_id SET (pg_attver=28752848);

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
ALTER TABLE ONLY public.process_sessions ALTER COLUMN process_id SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN scope_id SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN kind SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN command SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN started_at SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN expires_at SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN status SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN session_ref SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN run_id SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN sandbox_id SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN purpose SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN credential_files SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN tenant_id SET (pg_attver=28767648);
ALTER TABLE ONLY public.process_sessions ALTER COLUMN bot_actor SET (pg_attver=28767648);

CREATE TABLE public.projects (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.projects ALTER COLUMN id SET (pg_attver=28782200);
ALTER TABLE ONLY public.projects ALTER COLUMN json SET (pg_attver=28782200);
ALTER TABLE ONLY public.projects ALTER COLUMN tenant_id SET (pg_attver=28782200);

CREATE TABLE public.prompt_snapshots (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.prompt_snapshots ALTER COLUMN id SET (pg_attver=28793304);
ALTER TABLE ONLY public.prompt_snapshots ALTER COLUMN json SET (pg_attver=28793304);
ALTER TABLE ONLY public.prompt_snapshots ALTER COLUMN tenant_id SET (pg_attver=28793304);

CREATE TABLE public.qm_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.qm_settings ALTER COLUMN key SET (pg_attver=28805224);
ALTER TABLE ONLY public.qm_settings ALTER COLUMN value SET (pg_attver=28805224);
ALTER TABLE ONLY public.qm_settings ALTER COLUMN updated_at SET (pg_attver=28805224);

CREATE TABLE public.render_app_storage (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_app_storage ALTER COLUMN id SET (pg_attver=28816096);
ALTER TABLE ONLY public.render_app_storage ALTER COLUMN json SET (pg_attver=28816096);
ALTER TABLE ONLY public.render_app_storage ALTER COLUMN tenant_id SET (pg_attver=28816096);

CREATE TABLE public.render_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_deploy_bodies ALTER COLUMN id SET (pg_attver=28828136);
ALTER TABLE ONLY public.render_deploy_bodies ALTER COLUMN json SET (pg_attver=28828136);
ALTER TABLE ONLY public.render_deploy_bodies ALTER COLUMN tenant_id SET (pg_attver=28828136);

CREATE TABLE public.render_deploy_credentials (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_deploy_credentials ALTER COLUMN id SET (pg_attver=28839464);
ALTER TABLE ONLY public.render_deploy_credentials ALTER COLUMN json SET (pg_attver=28839464);
ALTER TABLE ONLY public.render_deploy_credentials ALTER COLUMN tenant_id SET (pg_attver=28839464);

CREATE TABLE public.render_sandbox_bases (
    id text NOT NULL,
    json jsonb NOT NULL
);
ALTER TABLE ONLY public.render_sandbox_bases ALTER COLUMN id SET (pg_attver=28850592);
ALTER TABLE ONLY public.render_sandbox_bases ALTER COLUMN json SET (pg_attver=28850592);

CREATE TABLE public.render_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_sandbox_bodies ALTER COLUMN id SET (pg_attver=28860592);
ALTER TABLE ONLY public.render_sandbox_bodies ALTER COLUMN json SET (pg_attver=28860592);
ALTER TABLE ONLY public.render_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=28860592);

CREATE TABLE public.render_sandbox_cleanup (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_sandbox_cleanup ALTER COLUMN id SET (pg_attver=28872616);
ALTER TABLE ONLY public.render_sandbox_cleanup ALTER COLUMN json SET (pg_attver=28872616);
ALTER TABLE ONLY public.render_sandbox_cleanup ALTER COLUMN tenant_id SET (pg_attver=28872616);

CREATE TABLE public.render_scratch_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.render_scratch_bodies ALTER COLUMN id SET (pg_attver=28883856);
ALTER TABLE ONLY public.render_scratch_bodies ALTER COLUMN json SET (pg_attver=28883856);
ALTER TABLE ONLY public.render_scratch_bodies ALTER COLUMN tenant_id SET (pg_attver=28883856);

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
ALTER TABLE ONLY public.run_activity ALTER COLUMN id SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN run_id SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN seq SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN parent_seq SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN type SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN payload SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN created_at SET (pg_attver=28898696);
ALTER TABLE ONLY public.run_activity ALTER COLUMN tenant_id SET (pg_attver=28898696);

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
ALTER TABLE ONLY public.run_signals ALTER COLUMN id SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN run_id SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN kind SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN text SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN payload SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN created_at SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN consumed_at SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN dedupe_key SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN tenant_id SET (pg_attver=28918984);
ALTER TABLE ONLY public.run_signals ALTER COLUMN replay_outcome SET (pg_attver=28918984);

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
ALTER TABLE ONLY public.runs ALTER COLUMN id SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN session_id SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN status SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN request SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN result SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN idempotency_key SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN attempts SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN max_attempts SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN lease_token SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN lease_expires_at SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN worker_id SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN created_at SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN started_at SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN finished_at SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN delivery_state SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN error_attempts SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN seq SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN turn_user_seq SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN retry_after SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN returned_at SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN last_stop SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN claim_priority SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN preemptions SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN tenant_id SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN handbacks SET (pg_attver=28936040);
ALTER TABLE ONLY public.runs ALTER COLUMN bot_limited SET (pg_attver=28936040);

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
ALTER TABLE ONLY public.sandbox_defaults ALTER COLUMN id SET (pg_attver=28964168);
ALTER TABLE ONLY public.sandbox_defaults ALTER COLUMN json SET (pg_attver=28964168);
ALTER TABLE ONLY public.sandbox_defaults ALTER COLUMN tenant_id SET (pg_attver=28964168);

CREATE TABLE public.sandbox_loads (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sandbox_loads ALTER COLUMN id SET (pg_attver=28975880);
ALTER TABLE ONLY public.sandbox_loads ALTER COLUMN json SET (pg_attver=28975880);
ALTER TABLE ONLY public.sandbox_loads ALTER COLUMN tenant_id SET (pg_attver=28975880);

CREATE TABLE public.sandbox_resource_rollout (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sandbox_resource_rollout ALTER COLUMN id SET (pg_attver=28987056);
ALTER TABLE ONLY public.sandbox_resource_rollout ALTER COLUMN json SET (pg_attver=28987056);
ALTER TABLE ONLY public.sandbox_resource_rollout ALTER COLUMN tenant_id SET (pg_attver=28987056);

CREATE TABLE public.sandbox_resources (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sandbox_resources ALTER COLUMN id SET (pg_attver=28998160);
ALTER TABLE ONLY public.sandbox_resources ALTER COLUMN json SET (pg_attver=28998160);
ALTER TABLE ONLY public.sandbox_resources ALTER COLUMN tenant_id SET (pg_attver=28998160);

CREATE TABLE public.sandbox_routing (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sandbox_routing ALTER COLUMN id SET (pg_attver=29009288);
ALTER TABLE ONLY public.sandbox_routing ALTER COLUMN json SET (pg_attver=29009288);
ALTER TABLE ONLY public.sandbox_routing ALTER COLUMN tenant_id SET (pg_attver=29009288);

CREATE TABLE public.secret_drops (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.secret_drops ALTER COLUMN id SET (pg_attver=29020840);
ALTER TABLE ONLY public.secret_drops ALTER COLUMN json SET (pg_attver=29020840);
ALTER TABLE ONLY public.secret_drops ALTER COLUMN tenant_id SET (pg_attver=29020840);

CREATE TABLE public.security_postures (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.security_postures ALTER COLUMN id SET (pg_attver=29031944);
ALTER TABLE ONLY public.security_postures ALTER COLUMN json SET (pg_attver=29031944);
ALTER TABLE ONLY public.security_postures ALTER COLUMN tenant_id SET (pg_attver=29031944);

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
ALTER TABLE ONLY public.session_goals ALTER COLUMN session_id SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN objective SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN status SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN floor SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN token_cap SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN tokens_used SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN active_ms SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN active_since SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN completion_note SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN cancel_note SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN governor SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN pause_reason SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN created_at SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN updated_at SET (pg_attver=29043112);
ALTER TABLE ONLY public.session_goals ALTER COLUMN tenant_id SET (pg_attver=29043112);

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
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN id SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN session_id SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN turn_seq SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN step SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN model SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN scope_label SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN truncated SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN created_at SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN ttft_ms SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN duration_ms SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN step_gap_ms SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN tool_wall_json SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN usage_json SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN transport_json SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN gap_phases_json SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN prompt_hash SET (pg_attver=29061008);
ALTER TABLE ONLY public.session_llm_requests ALTER COLUMN tenant_id SET (pg_attver=29061008);

CREATE TABLE public.session_mailbox (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.session_mailbox ALTER COLUMN id SET (pg_attver=29077992);
ALTER TABLE ONLY public.session_mailbox ALTER COLUMN json SET (pg_attver=29077992);
ALTER TABLE ONLY public.session_mailbox ALTER COLUMN tenant_id SET (pg_attver=29077992);

CREATE TABLE public.session_pins (
    id text NOT NULL,
    session_id text NOT NULL,
    text text,
    entry_seq integer,
    added_by text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.session_pins ALTER COLUMN id SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN session_id SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN text SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN entry_seq SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN added_by SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN created_at SET (pg_attver=29089096);
ALTER TABLE ONLY public.session_pins ALTER COLUMN tenant_id SET (pg_attver=29089096);

CREATE TABLE public.session_shares (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.session_shares ALTER COLUMN id SET (pg_attver=29101456);
ALTER TABLE ONLY public.session_shares ALTER COLUMN json SET (pg_attver=29101456);
ALTER TABLE ONLY public.session_shares ALTER COLUMN tenant_id SET (pg_attver=29101456);

CREATE TABLE public.session_spend_days (
    day bigint NOT NULL,
    rows jsonb NOT NULL,
    updated_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.session_spend_days ALTER COLUMN day SET (pg_attver=29116352);
ALTER TABLE ONLY public.session_spend_days ALTER COLUMN rows SET (pg_attver=29116352);
ALTER TABLE ONLY public.session_spend_days ALTER COLUMN updated_at SET (pg_attver=29116352);
ALTER TABLE ONLY public.session_spend_days ALTER COLUMN tenant_id SET (pg_attver=29116352);

CREATE TABLE public.session_spend_dirty (
    day bigint,
    session_id text,
    writer xid8 DEFAULT pg_current_xact_id() NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT session_spend_dirty_check CHECK ((num_nonnulls(day, session_id) = 1))
);
ALTER TABLE ONLY public.session_spend_dirty ALTER COLUMN day SET (pg_attver=29128680);
ALTER TABLE ONLY public.session_spend_dirty ALTER COLUMN session_id SET (pg_attver=29128680);
ALTER TABLE ONLY public.session_spend_dirty ALTER COLUMN writer SET (pg_attver=29128680);
ALTER TABLE ONLY public.session_spend_dirty ALTER COLUMN tenant_id SET (pg_attver=29128680);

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
ALTER TABLE ONLY public.sessions ALTER COLUMN id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN type SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN scope_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN thread_ref SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN created_at SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN title SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN channel_name SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN surface SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN last_activity SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN messages SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN turns SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN forked_from_session_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN forked_from_title SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN fork_boundary_seq SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN origin SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN origin_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN parent_session_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN spawn_meta SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN first_user_preview SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN last_user_preview SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN client_tools SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN last_user_activity SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN side_chat SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN slack_binding SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN runtime SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN persona_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN tenant_id SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN bot_work SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN ephemeral SET (pg_attver=29146768);
ALTER TABLE ONLY public.sessions ALTER COLUMN fire_and_forget SET (pg_attver=29146768);

CREATE TABLE public.sharing_postures (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sharing_postures ALTER COLUMN id SET (pg_attver=29171008);
ALTER TABLE ONLY public.sharing_postures ALTER COLUMN json SET (pg_attver=29171008);
ALTER TABLE ONLY public.sharing_postures ALTER COLUMN tenant_id SET (pg_attver=29171008);

CREATE TABLE public.skill_bundles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.skill_bundles ALTER COLUMN id SET (pg_attver=29182184);
ALTER TABLE ONLY public.skill_bundles ALTER COLUMN json SET (pg_attver=29182184);
ALTER TABLE ONLY public.skill_bundles ALTER COLUMN tenant_id SET (pg_attver=29182184);

CREATE TABLE public.skill_packs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.skill_packs ALTER COLUMN id SET (pg_attver=29193272);
ALTER TABLE ONLY public.skill_packs ALTER COLUMN json SET (pg_attver=29193272);
ALTER TABLE ONLY public.skill_packs ALTER COLUMN tenant_id SET (pg_attver=29193272);

CREATE TABLE public.skills (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.skills ALTER COLUMN id SET (pg_attver=29204400);
ALTER TABLE ONLY public.skills ALTER COLUMN json SET (pg_attver=29204400);
ALTER TABLE ONLY public.skills ALTER COLUMN tenant_id SET (pg_attver=29204400);

CREATE TABLE public.slack_accounts (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_accounts ALTER COLUMN id SET (pg_attver=29219184);
ALTER TABLE ONLY public.slack_accounts ALTER COLUMN json SET (pg_attver=29219184);
ALTER TABLE ONLY public.slack_accounts ALTER COLUMN tenant_id SET (pg_attver=29219184);

CREATE TABLE public.slack_emoji_catalog (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_emoji_catalog ALTER COLUMN id SET (pg_attver=29230320);
ALTER TABLE ONLY public.slack_emoji_catalog ALTER COLUMN json SET (pg_attver=29230320);
ALTER TABLE ONLY public.slack_emoji_catalog ALTER COLUMN tenant_id SET (pg_attver=29230320);

CREATE TABLE public.slack_installation (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_installation ALTER COLUMN id SET (pg_attver=29241824);
ALTER TABLE ONLY public.slack_installation ALTER COLUMN json SET (pg_attver=29241824);
ALTER TABLE ONLY public.slack_installation ALTER COLUMN tenant_id SET (pg_attver=29241824);

CREATE TABLE public.slack_session_status (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_session_status ALTER COLUMN id SET (pg_attver=29252952);
ALTER TABLE ONLY public.slack_session_status ALTER COLUMN json SET (pg_attver=29252952);
ALTER TABLE ONLY public.slack_session_status ALTER COLUMN tenant_id SET (pg_attver=29252952);

CREATE TABLE public.slack_staged_envelopes (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_staged_envelopes ALTER COLUMN id SET (pg_attver=29264456);
ALTER TABLE ONLY public.slack_staged_envelopes ALTER COLUMN json SET (pg_attver=29264456);
ALTER TABLE ONLY public.slack_staged_envelopes ALTER COLUMN tenant_id SET (pg_attver=29264456);

CREATE TABLE public.slack_task_acknowledgements (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.slack_task_acknowledgements ALTER COLUMN id SET (pg_attver=29276424);
ALTER TABLE ONLY public.slack_task_acknowledgements ALTER COLUMN json SET (pg_attver=29276424);
ALTER TABLE ONLY public.slack_task_acknowledgements ALTER COLUMN tenant_id SET (pg_attver=29276424);

CREATE TABLE public.smolmachines_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.smolmachines_sandbox_bodies ALTER COLUMN id SET (pg_attver=29288296);
ALTER TABLE ONLY public.smolmachines_sandbox_bodies ALTER COLUMN json SET (pg_attver=29288296);
ALTER TABLE ONLY public.smolmachines_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=29288296);

CREATE TABLE public.soul_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.soul_configs ALTER COLUMN id SET (pg_attver=29299400);
ALTER TABLE ONLY public.soul_configs ALTER COLUMN json SET (pg_attver=29299400);
ALTER TABLE ONLY public.soul_configs ALTER COLUMN tenant_id SET (pg_attver=29299400);

CREATE TABLE public.soul_history (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.soul_history ALTER COLUMN id SET (pg_attver=29314352);
ALTER TABLE ONLY public.soul_history ALTER COLUMN json SET (pg_attver=29314352);
ALTER TABLE ONLY public.soul_history ALTER COLUMN tenant_id SET (pg_attver=29314352);

CREATE TABLE public.source_auth_replay (
    event_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
ALTER TABLE ONLY public.source_auth_replay ALTER COLUMN event_id SET (pg_attver=29325864);
ALTER TABLE ONLY public.source_auth_replay ALTER COLUMN expires_at SET (pg_attver=29325864);

CREATE TABLE public.spend_limit_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.spend_limit_configs ALTER COLUMN id SET (pg_attver=29335808);
ALTER TABLE ONLY public.spend_limit_configs ALTER COLUMN json SET (pg_attver=29335808);
ALTER TABLE ONLY public.spend_limit_configs ALTER COLUMN tenant_id SET (pg_attver=29335808);

CREATE TABLE public.sprites_initialization (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.sprites_initialization ALTER COLUMN id SET (pg_attver=29346936);
ALTER TABLE ONLY public.sprites_initialization ALTER COLUMN json SET (pg_attver=29346936);
ALTER TABLE ONLY public.sprites_initialization ALTER COLUMN tenant_id SET (pg_attver=29346936);

CREATE TABLE public.suggested_activity_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.suggested_activity_profiles ALTER COLUMN id SET (pg_attver=29359000);
ALTER TABLE ONLY public.suggested_activity_profiles ALTER COLUMN json SET (pg_attver=29359000);
ALTER TABLE ONLY public.suggested_activity_profiles ALTER COLUMN tenant_id SET (pg_attver=29359000);

CREATE TABLE public.superserve_config_epochs (
    id text NOT NULL,
    json jsonb NOT NULL
);
ALTER TABLE ONLY public.superserve_config_epochs ALTER COLUMN id SET (pg_attver=29370768);
ALTER TABLE ONLY public.superserve_config_epochs ALTER COLUMN json SET (pg_attver=29370768);

CREATE TABLE public.superserve_sandbox_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.superserve_sandbox_bodies ALTER COLUMN id SET (pg_attver=29380744);
ALTER TABLE ONLY public.superserve_sandbox_bodies ALTER COLUMN json SET (pg_attver=29380744);
ALTER TABLE ONLY public.superserve_sandbox_bodies ALTER COLUMN tenant_id SET (pg_attver=29380744);

CREATE TABLE public.swarms (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.swarms ALTER COLUMN id SET (pg_attver=29391824);
ALTER TABLE ONLY public.swarms ALTER COLUMN json SET (pg_attver=29391824);
ALTER TABLE ONLY public.swarms ALTER COLUMN tenant_id SET (pg_attver=29391824);

CREATE TABLE public.team_members (
    team_id text NOT NULL,
    principal_id text NOT NULL,
    role text NOT NULL,
    added_by text NOT NULL,
    added_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT team_members_role_check CHECK ((role = ANY (ARRAY['member'::text, 'admin'::text])))
);
ALTER TABLE ONLY public.team_members ALTER COLUMN team_id SET (pg_attver=29402952);
ALTER TABLE ONLY public.team_members ALTER COLUMN principal_id SET (pg_attver=29402952);
ALTER TABLE ONLY public.team_members ALTER COLUMN role SET (pg_attver=29402952);
ALTER TABLE ONLY public.team_members ALTER COLUMN added_by SET (pg_attver=29402952);
ALTER TABLE ONLY public.team_members ALTER COLUMN added_at SET (pg_attver=29402952);
ALTER TABLE ONLY public.team_members ALTER COLUMN tenant_id SET (pg_attver=29402952);

CREATE TABLE public.team_rooms (
    team_id text NOT NULL,
    scope_id text NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.team_rooms ALTER COLUMN team_id SET (pg_attver=29420680);
ALTER TABLE ONLY public.team_rooms ALTER COLUMN scope_id SET (pg_attver=29420680);
ALTER TABLE ONLY public.team_rooms ALTER COLUMN tenant_id SET (pg_attver=29420680);

CREATE TABLE public.teams (
    team_id text NOT NULL,
    name text NOT NULL,
    isolated_in_open boolean DEFAULT false NOT NULL,
    created_by text NOT NULL,
    created_at bigint NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.teams ALTER COLUMN team_id SET (pg_attver=29433536);
ALTER TABLE ONLY public.teams ALTER COLUMN name SET (pg_attver=29433536);
ALTER TABLE ONLY public.teams ALTER COLUMN isolated_in_open SET (pg_attver=29433536);
ALTER TABLE ONLY public.teams ALTER COLUMN created_by SET (pg_attver=29433536);
ALTER TABLE ONLY public.teams ALTER COLUMN created_at SET (pg_attver=29433536);
ALTER TABLE ONLY public.teams ALTER COLUMN tenant_id SET (pg_attver=29433536);

CREATE TABLE public.tenant_external_orgs (
    issuer text NOT NULL,
    org_id text NOT NULL,
    tenant uuid NOT NULL,
    provisioned_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.tenant_external_orgs ALTER COLUMN issuer SET (pg_attver=29446696);
ALTER TABLE ONLY public.tenant_external_orgs ALTER COLUMN org_id SET (pg_attver=29446696);
ALTER TABLE ONLY public.tenant_external_orgs ALTER COLUMN tenant SET (pg_attver=29446696);
ALTER TABLE ONLY public.tenant_external_orgs ALTER COLUMN provisioned_at SET (pg_attver=29446696);
ALTER TABLE ONLY public.tenant_external_orgs ALTER COLUMN created_at SET (pg_attver=29446696);

CREATE TABLE public.tenants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT tenants_settings_check CHECK ((jsonb_typeof(settings) = 'object'::text))
);
ALTER TABLE ONLY public.tenants ALTER COLUMN id SET (pg_attver=29458176);
ALTER TABLE ONLY public.tenants ALTER COLUMN created_at SET (pg_attver=29458176);
ALTER TABLE ONLY public.tenants ALTER COLUMN settings SET (pg_attver=29458176);

CREATE TABLE public.todo_profiles (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.todo_profiles ALTER COLUMN id SET (pg_attver=29473376);
ALTER TABLE ONLY public.todo_profiles ALTER COLUMN json SET (pg_attver=29473376);
ALTER TABLE ONLY public.todo_profiles ALTER COLUMN tenant_id SET (pg_attver=29473376);

CREATE TABLE public.user_links (
    alias_id text NOT NULL,
    user_id uuid NOT NULL,
    evidence text NOT NULL,
    linked_by uuid,
    created_at timestamp with time zone NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT user_links_alias_id_check CHECK ((alias_id <> ''::text))
);
ALTER TABLE ONLY public.user_links ALTER COLUMN alias_id SET (pg_attver=29484480);
ALTER TABLE ONLY public.user_links ALTER COLUMN user_id SET (pg_attver=29484480);
ALTER TABLE ONLY public.user_links ALTER COLUMN evidence SET (pg_attver=29484480);
ALTER TABLE ONLY public.user_links ALTER COLUMN linked_by SET (pg_attver=29484480);
ALTER TABLE ONLY public.user_links ALTER COLUMN created_at SET (pg_attver=29484480);
ALTER TABLE ONLY public.user_links ALTER COLUMN tenant_id SET (pg_attver=29484480);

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
ALTER TABLE ONLY public.users ALTER COLUMN id SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN primary_alias SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN kind SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN first_seen_at SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN source SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN offboarded_at SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN offboarded_by SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN tenant_id SET (pg_attver=29498560);
ALTER TABLE ONLY public.users ALTER COLUMN display_name SET (pg_attver=29498560);

CREATE TABLE public.web_activity (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.web_activity ALTER COLUMN id SET (pg_attver=29531632);
ALTER TABLE ONLY public.web_activity ALTER COLUMN json SET (pg_attver=29531632);
ALTER TABLE ONLY public.web_activity ALTER COLUMN tenant_id SET (pg_attver=29531632);

CREATE TABLE public.web_ui_state (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.web_ui_state ALTER COLUMN id SET (pg_attver=29543160);
ALTER TABLE ONLY public.web_ui_state ALTER COLUMN json SET (pg_attver=29543160);
ALTER TABLE ONLY public.web_ui_state ALTER COLUMN tenant_id SET (pg_attver=29543160);

CREATE TABLE public.webhook_history (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.webhook_history ALTER COLUMN id SET (pg_attver=29554264);
ALTER TABLE ONLY public.webhook_history ALTER COLUMN json SET (pg_attver=29554264);
ALTER TABLE ONLY public.webhook_history ALTER COLUMN tenant_id SET (pg_attver=29554264);

CREATE TABLE public.webhooks (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.webhooks ALTER COLUMN id SET (pg_attver=29565416);
ALTER TABLE ONLY public.webhooks ALTER COLUMN json SET (pg_attver=29565416);
ALTER TABLE ONLY public.webhooks ALTER COLUMN tenant_id SET (pg_attver=29565416);

CREATE TABLE public.webui_model_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL
);
ALTER TABLE ONLY public.webui_model_configs ALTER COLUMN id SET (pg_attver=29576528);
ALTER TABLE ONLY public.webui_model_configs ALTER COLUMN json SET (pg_attver=29576528);
ALTER TABLE ONLY public.webui_model_configs ALTER COLUMN tenant_id SET (pg_attver=29576528);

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

ALTER TABLE ONLY public.held_pushes
    ADD CONSTRAINT held_pushes_pkey PRIMARY KEY (tenant_id, id);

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

CREATE INDEX items_mentions ON public.items USING btree (tenant_id, session_id, created_at) WHERE (body ? 'mentions'::text);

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

ALTER TABLE ONLY public.held_pushes
    ADD CONSTRAINT held_pushes_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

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

ALTER TABLE public.held_pushes ENABLE ROW LEVEL SECURITY;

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

CREATE POLICY tenant_isolation ON public.held_pushes USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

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
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0030-held-pushes', '2aa7645feeff8ced8c7f582610bedffe4947454f6b18c88b1811ee5818bf830c');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0031-items-mentions-index', '41ffab6bbe491ca5d492374fffec64ae476edf4919337e94a2c734211ee415ba');
INSERT INTO public.qm_schema_migrations(id, checksum) VALUES ('migrations/0032-persona-access-ask-role', 'bb315d1c12819fbcd5d200623dc2dd7e2813883a9a5d7f0ab81b1194b8599e69');
