SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.qm_claim_tenant_handle(claimant uuid, seed text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  DECLARE base text; candidate text; suffix text; room integer; n integer := 1;
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('qm-tenant-handle', 0));
    SELECT array_to_string(array_remove(string_to_array(
             string_agg(CASE WHEN strpos('abcdefghijklmnopqrstuvwxyz0123456789', c) > 0 THEN c ELSE '-' END, '' ORDER BY i),
             '-'), ''), '-')
      INTO base FROM unnest(string_to_array(lower(coalesce(seed, '')), NULL)) WITH ORDINALITY s(c, i);
    base := coalesce(nullif(base, ''), 'workspace');
    SELECT least(61, 63 - coalesce(max(length('-' || ref)), 0)) INTO room
      FROM (SELECT coalesce(d.json->>'name', d.id) AS ref FROM deployments d WHERE d.tenant_id = claimant) apps
     WHERE length('-' || ref) <= 61;
    LOOP
      suffix := CASE WHEN n = 1 THEN '' ELSE '-' || n END;
      IF length(suffix) >= room THEN
        RAISE EXCEPTION 'no free app handle fits beside the apps of workspace %', claimant;
      END IF;
      candidate := rtrim(left(base, room - length(suffix)), '-') || suffix;
      EXIT WHEN qm_tenant_handle(jsonb_build_object('handle', candidate)) IS NOT DISTINCT FROM candidate
        AND NOT EXISTS (SELECT 1 FROM tenants t WHERE qm_tenant_handle(t.settings) = candidate AND t.id IS DISTINCT FROM claimant)
        AND NOT EXISTS (SELECT 1 FROM deployments d
                         JOIN app_hosts h ON h.label = qm_app_host_label(jsonb_build_object('handle', candidate), coalesce(d.json->>'name', d.id))
                         WHERE d.tenant_id = claimant AND h.tenant <> claimant);
      n := n + 1;
    END LOOP;
    RETURN candidate;
  END $$;

REVOKE ALL ON FUNCTION public.qm_claim_tenant_handle(uuid, text) FROM PUBLIC;

UPDATE tenants SET settings = settings || jsonb_build_object('handle', qm_tenant_handle(settings))
  WHERE NOT settings ? 'handle' AND qm_tenant_handle(settings) IS NOT NULL;

DO $$
DECLARE t record;
BEGIN
  IF qm_boot_tenant() IS NOT NULL THEN RETURN; END IF;
  FOR t IN SELECT id, settings FROM tenants WHERE NOT settings ? 'handle'
             ORDER BY settings ? 'orgSlug' DESC, created_at, id LOOP
    UPDATE tenants SET settings = settings || jsonb_build_object('handle',
        qm_claim_tenant_handle(t.id, coalesce(t.settings->>'orgSlug', t.settings->>'brandName')))
      WHERE id = t.id;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.qm_tenant_handle(settings jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
      SELECT CASE WHEN h ~ '^[a-z0-9][a-z0-9-]{0,59}[a-z0-9]$' AND h <> ALL (ARRAY['auth', 'slack', 'mt', 'www', 'api', 'docs', 'apps', 'admin']) THEN h END
        FROM (SELECT settings->>'handle' AS h) picked
    $_$;

REINDEX INDEX public.tenants_app_handle;

CREATE OR REPLACE FUNCTION public.qm_self_serve_tenant(issuer text, org text, brand text) RETURNS TABLE(tenant uuid, created boolean, provisioned boolean, serving boolean)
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
      INSERT INTO tenants(settings)
        VALUES (jsonb_build_object('brandName', $3, 'handle', qm_claim_tenant_handle(NULL, $3), 'serving', false, 'deploymentModelKey', false))
        RETURNING id INTO found;
      INSERT INTO tenant_external_orgs(issuer, org_id, tenant) VALUES ($1, $2, found);
      fresh := true;
    END IF;
    RETURN QUERY SELECT found, fresh, o.provisioned_at IS NOT NULL, t.settings->>'serving' IS DISTINCT FROM 'false'
      FROM tenants t JOIN tenant_external_orgs o ON o.tenant = t.id WHERE t.id = found;
  END $_$;
