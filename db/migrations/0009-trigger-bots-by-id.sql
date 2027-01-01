WITH legacy AS (
  SELECT p.tenant_id, p.org_id, p.container,
         CASE WHEN NOT EXISTS (SELECT 1 FROM jsonb_each(p.bots) e WHERE jsonb_typeof(e.value) = 'object' AND e.value ? 'mode')
           THEN p.bots ELSE COALESCE((
           SELECT jsonb_object_agg(r.id, jsonb_build_object('name', e.key))
             FROM jsonb_each(p.bots) e
             CROSS JOIN LATERAL (
               SELECT COALESCE(
                 (SELECT COALESCE(m.bot_id, m.author_id) FROM channel_messages m
                   WHERE m.tenant_id = p.tenant_id AND m.org_id = p.org_id AND m.container = p.container
                     AND m.bot AND NOT m.self AND lower(m.author_name) = lower(e.key)
                     AND COALESCE(m.bot_id, m.author_id) IS NOT NULL
                   ORDER BY m.ts DESC LIMIT 1),
                 (SELECT COALESCE(m.bot_id, m.author_id) FROM channel_messages m
                   WHERE m.tenant_id = p.tenant_id AND m.org_id = p.org_id
                     AND m.bot AND NOT m.self AND lower(m.author_name) = lower(e.key)
                     AND COALESCE(m.bot_id, m.author_id) IS NOT NULL
                   ORDER BY m.ts DESC LIMIT 1)
               ) AS id
             ) r
            WHERE e.value ->> 'mode' IN ('action', 'user') AND r.id IS NOT NULL
         ), '{}'::jsonb) END AS bots
    FROM channel_policy p
), acted AS (
  SELECT b.tenant_id, b.org_id, b.container,
         jsonb_object_agg(b.id, jsonb_strip_nulls(jsonb_build_object('name', b.name))) AS bots
    FROM (
      SELECT DISTINCT ON (j.tenant_id, j.org_id, j.container, COALESCE(m.bot_id, m.author_id))
             j.tenant_id, j.org_id, j.container, COALESCE(m.bot_id, m.author_id) AS id, m.author_name AS name
        FROM ambient_judgments j
        JOIN channel_messages m
          ON m.tenant_id = j.tenant_id AND m.org_id = j.org_id AND m.surface = j.surface AND m.container = j.container
         AND m.ts BETWEEN j.ts_from AND j.ts_to AND m.bot AND NOT m.self
       WHERE j.decision = 'act' AND COALESCE(m.bot_id, m.author_id) IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM channel_messages h
            WHERE h.tenant_id = j.tenant_id AND h.org_id = j.org_id AND h.surface = j.surface
              AND h.container = j.container AND h.ts BETWEEN j.ts_from AND j.ts_to
              AND NOT h.bot AND NOT h.self AND NOT h.deleted)
       ORDER BY j.tenant_id, j.org_id, j.container, COALESCE(m.bot_id, m.author_id), m.ts DESC
    ) b
   GROUP BY 1, 2, 3
), changed AS (
  UPDATE channel_policy p
     SET bots = COALESCE(a.bots, '{}'::jsonb) || l.bots,
         updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
    FROM legacy l
    LEFT JOIN acted a ON a.tenant_id = l.tenant_id AND a.org_id = l.org_id AND a.container = l.container
   WHERE p.tenant_id = l.tenant_id AND p.org_id = l.org_id AND p.container = l.container
     AND p.bots IS DISTINCT FROM COALESCE(a.bots, '{}'::jsonb) || l.bots
  RETURNING p.*
)
INSERT INTO channel_policy_history(tenant_id, org_id, container, orders, bots, ambient_enabled, set_by, created_at)
SELECT tenant_id, org_id, container, orders, bots, ambient_enabled, 'system:migration', updated_at FROM changed;

DROP FUNCTION IF EXISTS claim_ambient_cursors();
DROP FUNCTION IF EXISTS claim_ambient_cursors_tenants();
DROP TABLE IF EXISTS ambient_cursors;
