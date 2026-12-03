import { fold } from "../identity/user-tenancy.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { activeMemberIds, PROJECT_GROUP_PREFIX, projectScopeId, type Project } from "../projects/project-store.ts";
import { SLACK } from "../surfaces/registry.ts";
import { isSystemActor, personalScope, scopeId, type ScopeId } from "../types.ts";
import type { DirectoryStore, MemberRecallRoom } from "./directory-store.ts";
import { canonicalPerson, rosterIds } from "./person.ts";

interface MemberRecallRow {
  kind: "channel" | "group" | "project";
  ref: string;
  label: string;
  container: string | null;
  project: Project | null;
  matched_members: string[] | null;
}

const MEMBER_RECALL_ROOMS_SQL = `
WITH seed AS (
  SELECT DISTINCT val, ${fold("val")} AS folded
  FROM unnest($3::text[]) AS raw(val)
  WHERE btrim(val) <> ''
),
dir_match AS (
  SELECT dm.principal_id, dm.slack_id, dm.type, dm.is_bot
  FROM directory_members dm
  WHERE dm.tenant_id = $1
    AND dm.org_id = $2
    AND (
      dm.principal_id IN (SELECT val FROM seed UNION SELECT folded FROM seed)
      OR (position('@' IN dm.principal_id) > 0 AND lower(dm.principal_id) IN (SELECT folded FROM seed WHERE position('@' IN folded) > 0))
      OR (dm.slack_id IS NOT NULL AND dm.slack_id <> '' AND dm.slack_id IN (SELECT val FROM seed))
    )
),
actor_aliases AS (
  SELECT DISTINCT val, ${fold("val")} AS folded
  FROM (
    SELECT val FROM seed
    UNION
    SELECT dm.principal_id AS val FROM dir_match dm WHERE dm.type = 'internal' AND dm.is_bot IS NOT TRUE
    UNION
    SELECT dm.slack_id AS val FROM dir_match dm WHERE dm.type = 'internal' AND dm.is_bot IS NOT TRUE AND dm.slack_id IS NOT NULL AND dm.slack_id <> ''
  ) a
  WHERE btrim(val) <> ''
),
alias_match AS (
  SELECT val AS id FROM actor_aliases
  UNION
  SELECT folded AS id FROM actor_aliases
),
blocked AS (
  SELECT (
    NOT EXISTS (SELECT 1 FROM actor_aliases)
    OR EXISTS (SELECT 1 FROM dir_match dm WHERE dm.type <> 'internal' OR dm.is_bot IS TRUE)
    OR EXISTS (
      SELECT 1 FROM directory_members dm
      WHERE dm.tenant_id = $1
        AND dm.org_id = $2
        AND (dm.type <> 'internal' OR dm.is_bot IS TRUE)
        AND (
          dm.principal_id IN (SELECT id FROM alias_match)
          OR (position('@' IN dm.principal_id) > 0 AND lower(dm.principal_id) IN (SELECT folded FROM actor_aliases WHERE position('@' IN folded) > 0))
          OR (dm.slack_id IS NOT NULL AND dm.slack_id <> '' AND dm.slack_id IN (SELECT val FROM actor_aliases))
        )
    )
    OR EXISTS (
      SELECT 1 FROM sharing_postures sp
      WHERE sp.tenant_id = $1
        AND sp.id IN ('org:' || $2, $4)
        AND lower(btrim(COALESCE(sp.json->>'posture', ''))) <> 'open'
    )
    OR (
      $5::text IS NOT NULL AND (
        EXISTS (
          SELECT 1 FROM sessions s
          WHERE s.tenant_id = $1
            AND s.id = $5::text
            AND (s.scope_id <> $4 OR s.bot_work)
        )
        OR EXISTS (
          SELECT 1 FROM participants p
          WHERE p.tenant_id = $1
            AND p.session_id = $5::text
            AND ${fold("p.principal_id")} NOT IN (SELECT folded FROM actor_aliases)
        )
        OR EXISTS (
          SELECT 1 FROM session_shares ss
          WHERE ss.tenant_id = $1
            AND ss.json->>'sessionId' = $5::text
        )
      )
    )
  ) AS value
)
SELECT kind, ref, label, container, project, matched_members
FROM (
  SELECT
    'channel'::text AS kind,
    'channel:' || c.channel_id AS scope_id,
    c.channel_id AS ref,
    c.name AS label,
    c.channel_id AS container,
    NULL::jsonb AS project,
    NULL::text[] AS matched_members
  FROM (
    SELECT DISTINCT m.channel_id
    FROM directory_channel_members m
    WHERE m.tenant_id = $1
      AND m.org_id = $2
      AND NOT (SELECT value FROM blocked)
      AND m.principal_id IN (SELECT id FROM alias_match)
  ) mc
  JOIN directory_channels c
    ON c.tenant_id = $1
   AND c.org_id = $2
   AND c.channel_id = mc.channel_id
  WHERE c.roster_known = TRUE
    AND btrim(c.channel_id) <> ''
    AND left(upper(btrim(c.channel_id)), 1) <> 'D'
    AND NOT EXISTS (
      SELECT 1 FROM channel_state cs
      WHERE cs.tenant_id = $1
        AND cs.org_id = $2
        AND cs.surface = '${SLACK}'
        AND cs.container = c.channel_id
        AND cs.kind = 'dm'
    )
  UNION ALL
  SELECT
    'group'::text AS kind,
    'group:' || g.group_id AS scope_id,
    g.group_id AS ref,
    COALESCE(dc.name, '') AS label,
    CASE WHEN g.surface = '${SLACK}' THEN g.group_id ELSE NULL END AS container,
    NULL::jsonb AS project,
    NULL::text[] AS matched_members
  FROM (
    SELECT DISTINCT m.group_id
    FROM directory_group_members m
    WHERE m.tenant_id = $1
      AND m.org_id = $2
      AND NOT (SELECT value FROM blocked)
      AND m.principal_id IN (SELECT id FROM alias_match)
  ) mg
  JOIN directory_groups g
    ON g.tenant_id = $1
   AND g.org_id = $2
   AND g.group_id = mg.group_id
  LEFT JOIN directory_channels dc
    ON g.surface = '${SLACK}'
   AND dc.tenant_id = $1
   AND dc.org_id = $2
   AND dc.channel_id = g.group_id
  WHERE g.roster_known = TRUE
    AND btrim(g.group_id) <> ''
    AND NOT starts_with(g.group_id, '${PROJECT_GROUP_PREFIX}')
    AND NOT (g.surface = '${SLACK}' AND left(upper(btrim(g.group_id)), 1) = 'D')
    AND NOT EXISTS (
      SELECT 1 FROM channel_state cs
      WHERE cs.tenant_id = $1
        AND cs.org_id = $2
        AND cs.surface = g.surface
        AND cs.container = g.group_id
        AND cs.kind = 'dm'
    )
  UNION ALL
  SELECT
    'project'::text AS kind,
    'group:${PROJECT_GROUP_PREFIX}' || p.id AS scope_id,
    p.id AS ref,
    COALESCE(p.json->>'name', '') AS label,
    NULL::text AS container,
    p.json AS project,
    pm.matched_members
  FROM projects p
  CROSS JOIN LATERAL (
    SELECT ARRAY(
      SELECT DISTINCT m.member_id
      FROM (
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.json->'memberIds') = 'array' THEN p.json->'memberIds' ELSE '[]'::jsonb END
        ) AS member_id
        UNION ALL
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.json->'channelMemberIds') = 'array' THEN p.json->'channelMemberIds' ELSE '[]'::jsonb END
        ) AS member_id
      ) m
      WHERE ${fold("m.member_id")} IN (SELECT folded FROM actor_aliases)
    ) AS matched_members
  ) pm
  WHERE NOT (SELECT value FROM blocked)
    AND p.tenant_id = $1
    AND p.id <> ''
    AND p.json->>'orgId' = $2
    AND COALESCE(p.json->>'ownerId', '') <> ''
    AND jsonb_typeof(p.json->'memberIds') = 'array'
    AND cardinality(pm.matched_members) > 0
) rooms
WHERE NOT EXISTS (
  SELECT 1 FROM sharing_postures sp
  WHERE sp.tenant_id = $1
    AND sp.id = rooms.scope_id
    AND lower(btrim(COALESCE(sp.json->>'posture', ''))) <> 'open'
)
ORDER BY kind, ref
`;

function isSlackDmContainer(id: string): boolean {
  const trimmed = id.trim();
  return trimmed.length > 0 && (trimmed[0] === "D" || trimmed[0] === "d");
}

function memberRecallActorActive(actorId: string, isActiveMember?: (principalId: string) => boolean): boolean {
  const trimmed = actorId.trim();
  if (!trimmed || isSystemActor(trimmed)) return false;
  const canonical = canonicalPerson(trimmed);
  if (!canonical || isSystemActor(canonical)) return false;
  return !isActiveMember || (isActiveMember(trimmed) && isActiveMember(canonical));
}

function buildMemberRecallRooms(
  rows: readonly MemberRecallRow[],
  isActiveMember?: (principalId: string) => boolean,
): Map<ScopeId, MemberRecallRoom> {
  const isActive = (id: string) => memberRecallActorActive(id, isActiveMember);
  const rooms = new Map<ScopeId, MemberRecallRoom>();
  for (const row of rows) {
    const ref = row.ref.trim();
    if (!ref) continue;
    const name = row.label.trim();
    if (row.kind === "channel") {
      const container = row.container ?? "";
      if (!container.trim() || isSlackDmContainer(container)) continue;
      const scope = scopeId("channel", container);
      rooms.set(scope, { label: name ? `#${name}` : scope, container });
    } else if (row.kind === "group") {
      if (ref.startsWith(PROJECT_GROUP_PREFIX)) continue;
      const container = row.container ?? undefined;
      if (container !== undefined && (!container.trim() || isSlackDmContainer(container))) continue;
      const scope = scopeId("group", ref);
      rooms.set(scope, container ? { label: name || scope, container } : { label: name || scope });
    } else if (row.kind === "project" && row.project && row.matched_members?.length) {
      const active = activeMemberIds(row.project, isActive);
      if (!row.matched_members.some((id) => active.includes(id))) continue;
      const scope = projectScopeId(row.project.id);
      rooms.set(scope, { label: name ? `${name} (web project)` : scope });
    }
  }
  return rooms;
}

export function createMemberRecallRooms(deps: {
  pg: PgPool;
  orgId: string;
}): NonNullable<DirectoryStore["memberRecallRooms"]> {
  const { pg, orgId } = deps;
  return async function memberRecallRooms(tenant, actorId, sessionId, isActiveMember) {
    if (sessionId !== undefined && !sessionId.trim()) return new Map();
    const rawActor = actorId.trim();
    if (!memberRecallActorActive(rawActor, isActiveMember)) return new Map();
    const aliases = rosterIds(rawActor);
    if (!aliases.length || aliases.some((alias) => !memberRecallActorActive(alias, isActiveMember))) return new Map();
    const rows = (await pg
      .forTenant(tenant)
      .q(MEMBER_RECALL_ROOMS_SQL, [
        tenant.id,
        orgId,
        aliases,
        personalScope(rawActor),
        sessionId ?? null,
      ])) as unknown as MemberRecallRow[];
    return buildMemberRecallRooms(rows, isActiveMember);
  };
}
