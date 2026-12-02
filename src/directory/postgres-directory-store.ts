import { likeEscape } from "../persistence/like.ts";
import { orgId as configOrgId } from "../config.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { personalScope, type PrincipalType } from "../types.ts";
import { fold } from "../identity/user-tenancy.ts";
import { PROJECT_GROUP_PREFIX } from "../projects/project-store.ts";
import { SLACK } from "../surfaces/registry.ts";
import {
  buildMemberRecallRooms,
  memberRecallActorActive,
  type MemberRecallRow,
} from "../resolution/scope-membership.ts";
import { foldPrincipalId, rosterIds } from "./person.ts";
import {
  MAX_CANDIDATES,
  groupParticipantsKey,
  normDirectoryQuery,
  type ChannelMembershipFacts,
  type DirectoryChannel,
  type DirectoryMember,
  type DirectoryStore,
  type ScopeMembershipFacts,
} from "./directory-store.ts";
import { createDirectorySync } from "./directory-sync.ts";
import { withTenant } from "../tenants/context.ts";
import { APP_HOSTS_KEY } from "../tenants/app-handle.ts";

function memberRow(r: Record<string, unknown>): DirectoryMember {
  return {
    principalId: r.principal_id as string,
    displayName: r.display_name as string,
    type: r.type as PrincipalType,
    ...(r.slack_id ? { slackId: r.slack_id as string } : {}),
    ...(r.avatar_url ? { avatarUrl: r.avatar_url as string } : {}),
    ...(typeof r.is_bot === "boolean" ? { isBot: r.is_bot } : {}),
  };
}
const MEMBER_COLS = "principal_id, display_name, type, slack_id, avatar_url, is_bot";
function channelRow(r: Record<string, unknown>): DirectoryChannel {
  return {
    channelId: r.channel_id as string,
    name: r.name as string,
    isPrivate: r.is_private as boolean,
    ...(r.is_external ? { isExternal: true } : {}),
  };
}

const rosterCoversAudience = (channel: { is_external?: unknown }) => channel.is_external !== true;

function channelMembershipOf(row: Record<string, unknown>): boolean | undefined {
  if (row.roster_known !== true) return undefined;
  return row.member === true || row.is_private === true ? row.member === true : undefined;
}

function groupMembershipOf(row: Record<string, unknown>): boolean | undefined {
  if (row.member === true) return true;
  if (row.listed !== true) return row.synced === true ? false : undefined;
  return row.roster_known === true ? false : undefined;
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
    ON dc.tenant_id = $1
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
        AND cs.surface IN (g.surface, '${SLACK}')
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

export function createPostgresDirectoryStore(connectionString: string): DirectoryStore {
  const orgId = configOrgId();
  const pg = createPgPool(connectionString);
  const { q, pool } = pg;

  async function tenantFrom(lookup: "qm_tenant_for_app_handle" | "qm_tenant_for_app_host", key: string) {
    const rows = await q(`SELECT ${lookup}($1)::text AS id`, [key]);
    return typeof rows[0]?.id === "string" ? rows[0].id : undefined;
  }

  async function getMany(principalIds: readonly string[]): Promise<Map<string, DirectoryMember>> {
    if (!principalIds.length) return new Map();
    const emails = principalIds.map(foldPrincipalId).filter((id) => id.includes("@"));
    const rows = (
      await q(
        `SELECT ${MEMBER_COLS} FROM directory_members WHERE org_id = $1
        AND (principal_id = ANY($2::text[]) OR lower(principal_id) = ANY($3::text[]))`,
        [orgId, principalIds, emails],
      )
    ).map(memberRow);
    return new Map(
      principalIds.flatMap((id) => {
        const key = foldPrincipalId(id);
        const row =
          rows.find((member) => member.principalId === id) ??
          (key.includes("@") ? rows.find((member) => member.principalId.toLowerCase() === key) : undefined);
        return row ? [[id, row]] : [];
      }),
    );
  }

  async function channelMemberships(
    channelIds: readonly string[],
    principalId: string,
  ): Promise<Map<string, ChannelMembershipFacts>> {
    if (!channelIds.length) return new Map();
    const rows = await q(
      `SELECT ids.channel_id, c.is_private, c.roster_known,
         EXISTS (
           SELECT 1 FROM directory_channel_members m
           WHERE m.org_id = $1 AND m.channel_id = ids.channel_id AND m.principal_id = ANY($3::text[])
         ) AS member
       FROM unnest($2::text[]) AS ids(channel_id)
       LEFT JOIN directory_channels c ON c.org_id = $1 AND c.channel_id = ids.channel_id`,
      [orgId, [...new Set(channelIds)], rosterIds(principalId)],
    );
    return new Map(
      rows.map((row) => [
        row.channel_id as string,
        {
          member: row.member === true,
          membership: channelMembershipOf(row),
          isPrivate: (row.is_private as boolean | null) ?? undefined,
        },
      ]),
    );
  }

  async function rosterPrincipalIds(kind: "channel" | "group", id: string): Promise<string[]> {
    const rows = await q(
      kind === "channel"
        ? "SELECT principal_id FROM directory_channel_members WHERE org_id = $1 AND channel_id = $2 ORDER BY principal_id"
        : "SELECT principal_id FROM directory_group_members WHERE org_id = $1 AND group_id = $2 ORDER BY principal_id",
      [orgId, id],
    );
    return rows.map((row) => row.principal_id as string);
  }

  async function groupMemberships(
    groupIds: readonly string[],
    principalId: string,
  ): Promise<Map<string, ScopeMembershipFacts>> {
    if (!groupIds.length) return new Map();
    const rows = await q(
      `SELECT ids.group_id, g.group_id IS NOT NULL AS listed, COALESCE(g.roster_known, FALSE) AS roster_known,
         EXISTS (
           SELECT 1 FROM directory_group_members m
           WHERE m.org_id = $1 AND m.group_id = ids.group_id AND m.principal_id = ANY($3::text[])
         ) AS member,
         EXISTS (SELECT 1 FROM directory_sync WHERE org_id = $1 AND groups_hash IS NOT NULL) AS synced
       FROM unnest($2::text[]) AS ids(group_id)
       LEFT JOIN directory_groups g ON g.org_id = $1 AND g.group_id = ids.group_id`,
      [orgId, [...new Set(groupIds)], rosterIds(principalId)],
    );
    return new Map(
      rows.map((row) => [row.group_id as string, { member: row.member === true, membership: groupMembershipOf(row) }]),
    );
  }

  async function pick<T>(
    query: string,
    table: string,
    idCol: string,
    labelLcCol: string,
    cols: string,
    map: (r: Record<string, unknown>) => T,
  ): Promise<{ kind: "one"; item: T } | { kind: "ambiguous"; items: T[] } | { kind: "none" }> {
    const qn = normDirectoryQuery(query);
    if (!qn) return { kind: "none" };
    const from = `FROM ${table} WHERE org_id = $1`;

    const byId = await q(`SELECT ${cols} ${from} AND lower(${idCol}) = $2 LIMIT 1`, [orgId, qn]);
    if (byId.length) return { kind: "one", item: map(byId[0]!) };

    const exact = await q(
      `SELECT ${cols} ${from} AND ${labelLcCol} = $2 ORDER BY ${idCol} LIMIT ${MAX_CANDIDATES + 1}`,
      [orgId, qn],
    );
    if (exact.length === 1) return { kind: "one", item: map(exact[0]!) };
    if (exact.length > 1) return { kind: "ambiguous", items: exact.slice(0, MAX_CANDIDATES).map(map) };

    const esc = likeEscape(qn);
    let pool2 = await q(
      `SELECT ${cols} ${from} AND ${labelLcCol} LIKE $2 ESCAPE '\\' ORDER BY ${labelLcCol}, ${idCol} LIMIT ${MAX_CANDIDATES + 1}`,
      [orgId, `${esc}%`],
    );
    if (!pool2.length) {
      pool2 = await q(
        `SELECT ${cols} ${from} AND ${labelLcCol} LIKE $2 ESCAPE '\\' ORDER BY ${labelLcCol}, ${idCol} LIMIT ${MAX_CANDIDATES + 1}`,
        [orgId, `%${esc}%`],
      );
    }
    if (!pool2.length) return { kind: "none" };
    if (pool2.length === 1) return { kind: "one", item: map(pool2[0]!) };
    return { kind: "ambiguous", items: pool2.slice(0, MAX_CANDIDATES).map(map) };
  }

  async function readGroupRosters(groupIds: readonly string[]): Promise<Map<string, DirectoryMember[]>> {
    const rosters = new Map<string, DirectoryMember[]>();
    if (!groupIds.length) return rosters;
    const rows = await q(
      `SELECT group_row.group_id, roster.principal_id AS roster_principal_id,
              member.principal_id, member.display_name, member.type, member.slack_id, member.avatar_url, member.is_bot
       FROM directory_groups group_row
       JOIN directory_group_members roster
         ON roster.org_id = group_row.org_id AND roster.group_id = group_row.group_id
       LEFT JOIN directory_members member
         ON member.org_id = roster.org_id AND member.principal_id = roster.principal_id
       WHERE group_row.org_id = $1 AND group_row.group_id = ANY($2::text[]) AND group_row.roster_known = TRUE
       ORDER BY group_row.group_id, roster.principal_id`,
      [orgId, [...groupIds]],
    );
    const incomplete = new Set<string>();
    for (const row of rows) {
      const groupId = row.group_id as string;
      if (!row.principal_id) incomplete.add(groupId);
      else rosters.set(groupId, [...(rosters.get(groupId) ?? []), memberRow(row)]);
    }
    for (const groupId of incomplete) rosters.delete(groupId);
    return rosters;
  }

  async function branded(rows: Record<string, unknown>[]) {
    const found = await Promise.all(
      rows.map(({ id }) =>
        withTenant(String(id), async () => {
          const [tenant] = await q(
            `SELECT settings->>'brandName' AS brand, qm_tenant_handle(settings) AS handle,
                    id IN (SELECT qm_serving_tenants()) AS serving
               FROM tenants WHERE id = $1`,
            [id],
          );
          if (tenant?.serving !== true) return [];
          return [
            {
              id: String(id),
              ...(typeof tenant.brand === "string" ? { brandName: tenant.brand } : {}),
              ...(typeof tenant.handle === "string" ? { handle: tenant.handle } : {}),
            },
          ];
        }),
      ),
    );
    return found.flat();
  }

  return {
    ...createDirectorySync({ q, pool, orgId }),
    async meta() {
      const rows = await q("SELECT workspace_url, app_icon_url FROM directory_meta WHERE org_id = $1", [orgId]);
      return {
        workspaceUrl: (rows[0]?.workspace_url as string | null) ?? null,
        appIconUrl: (rows[0]?.app_icon_url as string | null) ?? null,
      };
    },

    async tenantsForEmail(email) {
      const rows = await q("SELECT tenant_id::text AS id FROM qm_tenants_for_email($1) ORDER BY tenant_id", [email]);
      return branded(rows);
    },

    async tenantsForPrincipal(principal) {
      const rows = await q("SELECT tenant::text AS id FROM qm_tenants_for_principal($1) tenant ORDER BY tenant", [
        principal,
      ]);
      return branded(rows);
    },

    tenantForAppHost: (label) => tenantFrom("qm_tenant_for_app_host", label),

    async setAppHandle(handle) {
      try {
        await q("SELECT qm_set_tenant_handle($1)", [handle]);
        return "ok";
      } catch (error) {
        const { code, constraint } = error as { code?: string; constraint?: string };
        if (code === "23505") return constraint === APP_HOSTS_KEY ? "app_taken" : "taken";
        throw error;
      }
    },

    async channelMember(channelId, principalId) {
      return (await channelMemberships([channelId], principalId)).get(channelId)?.member === true;
    },

    async rosterCoversAudience(channelId) {
      const rows = await q("SELECT is_external FROM directory_channels WHERE org_id = $1 AND channel_id = $2", [
        orgId,
        channelId,
      ]);
      return rows.length ? rosterCoversAudience(rows[0]!) : undefined;
    },

    async channelMemberIds(channelId) {
      const known = await q("SELECT roster_known FROM directory_channels WHERE org_id = $1 AND channel_id = $2", [
        orgId,
        channelId,
      ]);
      if (known[0]?.roster_known !== true) return undefined;
      return rosterPrincipalIds("channel", channelId);
    },

    rosterPrincipalIds,

    async channelMembership(channelId, principalId) {
      return (await channelMemberships([channelId], principalId)).get(channelId)?.membership;
    },

    channelMemberships,

    async channelPrivacy(channelId) {
      const rows = await q("SELECT is_private FROM directory_channels WHERE org_id = $1 AND channel_id = $2 LIMIT 1", [
        orgId,
        channelId,
      ]);
      return rows.length > 0 ? (rows[0]!.is_private as boolean) : undefined;
    },

    async resolveGroupByParticipants(participants, surface) {
      const key = groupParticipantsKey(participants);
      if (!key) return { kind: "none" };
      const rows = await q(
        `SELECT m.group_id FROM directory_group_members m
         JOIN directory_groups g ON g.org_id = m.org_id AND g.group_id = m.group_id AND g.surface = $3
         WHERE m.org_id = $1
         GROUP BY m.group_id
         HAVING string_agg(DISTINCT m.principal_id, ',' ORDER BY m.principal_id) = $2
         LIMIT 1`,
        [orgId, key, surface],
      );
      return rows.length ? { kind: "one", groupId: rows[0]!.group_id as string } : { kind: "none" };
    },

    async groupMember(groupId, principalId) {
      return (await groupMemberships([groupId], principalId)).get(groupId)?.member === true;
    },

    async groupMembership(groupId, principalId) {
      return (await groupMemberships([groupId], principalId)).get(groupId)?.membership;
    },

    groupMemberships,

    async listGroupsFor(principalId) {
      const rows = await q(
        "SELECT DISTINCT group_id FROM directory_group_members WHERE org_id = $1 AND principal_id = ANY($2::text[]) ORDER BY group_id",
        [orgId, rosterIds(principalId)],
      );
      return rows.map((row) => row.group_id as string);
    },

    async conversationMembers(kind, id) {
      if (kind === "group") return (await readGroupRosters([id])).get(id);
      const rows = await q(
        `SELECT channel.roster_known, channel.is_external, roster.principal_id AS roster_principal_id,
                member.principal_id, member.display_name, member.type, member.slack_id, member.is_bot
         FROM directory_channels channel
         LEFT JOIN directory_channel_members roster
           ON roster.org_id = channel.org_id AND roster.channel_id = channel.channel_id
         LEFT JOIN directory_members member
           ON member.org_id = roster.org_id AND member.principal_id = roster.principal_id
         WHERE channel.org_id = $1 AND channel.channel_id = $2
         ORDER BY roster.principal_id`,
        [orgId, id],
      );
      if (!rows.length || rows[0]?.roster_known !== true || !rosterCoversAudience(rows[0])) return undefined;
      if (rows.some((row) => !row.roster_principal_id || !row.principal_id)) return undefined;
      return rows.map(memberRow);
    },

    groupRosters: readGroupRosters,

    async listChannelsFor(principalId) {
      const rows = await q(
        `SELECT channel_id, name, is_private, is_external FROM directory_channels c
         WHERE org_id = $1 AND (is_private = FALSE OR EXISTS (
           SELECT 1 FROM directory_channel_members m
           WHERE m.org_id = c.org_id AND m.channel_id = c.channel_id AND m.principal_id = ANY($2::text[])))
         ORDER BY name_lc`,
        [orgId, rosterIds(principalId)],
      );
      return rows.map(channelRow);
    },

    async memberRecallRooms(tenant, actorId, sessionId, isActiveMember) {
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
    },

    async list() {
      const rows = await q(`SELECT ${MEMBER_COLS} FROM directory_members WHERE org_id = $1`, [orgId]);
      return rows.map(memberRow);
    },

    async teammateName(tenant, principalId) {
      const ids = rosterIds(principalId);
      const rows = await pg.forTenant(tenant).q(
        `SELECT btrim(display_name) AS name FROM directory_members
         WHERE tenant_id = $1 AND org_id = $2 AND type = 'internal' AND is_bot IS NOT TRUE
           AND btrim(display_name) <> ''
           AND NOT (principal_id = ANY($3::text[]) OR lower(principal_id) = ANY($3::text[])
             OR coalesce(slack_id, '') = ANY($3::text[]))
         ORDER BY display_name_lc LIMIT 1`,
        [tenant.id, orgId, ids],
      );
      return (rows[0]?.name as string | undefined) ?? null;
    },

    async listChannels() {
      const rows = await q(
        "SELECT channel_id, name, is_private, is_external FROM directory_channels WHERE org_id = $1",
        [orgId],
      );
      return rows.map(channelRow);
    },

    getMany,
    async get(principalId) {
      return (await getMany([principalId])).get(principalId) ?? null;
    },

    async getBySlackIds(slackIds) {
      if (!slackIds.length) return new Map();
      const rows = await q(
        `SELECT ${MEMBER_COLS} FROM directory_members
         WHERE org_id = $1 AND (slack_id = ANY($2::text[]) OR (slack_id IS NULL AND principal_id = ANY($2::text[])))`,
        [orgId, slackIds],
      );
      return new Map(rows.map(memberRow).map((member) => [member.slackId ?? member.principalId, member]));
    },

    async resolve(query) {
      const bySlackId = await q(
        `SELECT ${MEMBER_COLS} FROM directory_members WHERE org_id = $1 AND slack_id = $2 LIMIT 1`,
        [orgId, query.trim()],
      );
      if (bySlackId.length) return { kind: "one", member: memberRow(bySlackId[0]!) };
      const m = await pick(query, "directory_members", "principal_id", "display_name_lc", MEMBER_COLS, memberRow);
      if (m.kind === "one") return { kind: "one", member: m.item };
      if (m.kind === "ambiguous") return { kind: "ambiguous", candidates: m.items };
      return { kind: "none" };
    },

    async resolveChannel(query) {
      const m = await pick(
        query,
        "directory_channels",
        "channel_id",
        "name_lc",
        "channel_id, name, is_private, is_external",
        channelRow,
      );
      if (m.kind === "one") return { kind: "one", channel: m.item };
      if (m.kind === "ambiguous") return { kind: "ambiguous", candidates: m.items };
      return { kind: "none" };
    },
  };
}
