CREATE UNIQUE INDEX tenants_discord_guild_uidx ON public.tenants ((settings #>> '{discord,guildId}'))
  WHERE settings ? 'discord';
CREATE UNIQUE INDEX tenants_discord_bot_uidx ON public.tenants ((settings #>> '{discord,botUserId}'))
  WHERE settings ? 'discord';

CREATE FUNCTION public.qm_discord_bindings(guild text DEFAULT NULL)
  RETURNS TABLE (tenant_id uuid, id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp'
  AS $$
    SELECT t.id, t.settings #>> '{discord,version}'
    FROM public.tenants t
    WHERE t.settings ? 'discord' AND t.id IN (SELECT public.qm_serving_tenants())
      AND (guild IS NULL OR t.settings #>> '{discord,guildId}' = guild)
  $$;

-- The app role has read access to tenants, not arbitrary settings writes.
CREATE FUNCTION public.qm_set_discord_settings(workspace uuid, config jsonb)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp'
  AS $$
    UPDATE public.tenants
    SET settings = CASE WHEN config IS NULL THEN settings - 'discord'
                        ELSE jsonb_set(settings, '{discord}', config) END
    WHERE id = workspace AND id = public.qm_bound_tenant()
  $$;
