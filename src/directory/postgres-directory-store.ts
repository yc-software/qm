import { likeEscape } from "../persistence/like.ts";
import { orgId as configOrgId } from "../config.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import type { PrincipalType } from "../types.ts";
import { foldPrincipalId, rosterIds } from "./person.ts";
import {
  MAX_CANDIDATES,
  groupParticipantsKey,
  normDirectoryQuery,
  rosterCoverageKey,
  type ChannelMembershipFacts,
  type DirectoryChannel,
  type RoomAudienceStatus,
  type DirectoryMember,
  type DirectoryStore,
  type RosterCoverageInfo,
  type ScopeMembershipFacts,
} from "./directory-store.ts";
import { createDirectorySync } from "./directory-sync.ts";
import { createMemberRecallRooms } from "./member-recall-rooms.ts";
import { withTenant } from "../tenants/context.ts";
import { APP_HOSTS_KEY } from "../tenants/app-handle.ts";
import { GENERIC_CHAT } from "../surfaces/generic-chat/protocol.ts";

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

const rosterCoversAudience = (channel: {
  roster_known?: unknown;
  is_external?: unknown;
  has_confirmed_external?: unknown;
}) => channel.roster_known === true && channel.is_external !== true && channel.has_confirmed_external !== true;

function channelMembershipOf(row: Record<string, unknown>): boolean | undefined {
  if (row.roster_known !== true) return row.is_private === true && row.observed_at != null ? false : undefined;
  return row.member === true || row.is_private === true ? row.member === true : undefined;
}

function groupMembershipOf(row: Record<string, unknown>): boolean | undefined {
  if (row.member === true) return true;
  if (row.listed !== true) return row.synced === true ? false : undefined;
  return row.roster_known === true || row.observed_at != null ? false : undefined;
}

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
        AND (principal_id = ANY($2::text[]) OR slack_id = ANY($2::text[]) OR lower(principal_id) = ANY($3::text[]))`,
        [orgId, principalIds, emails],
      )
    ).map(memberRow);
    return new Map(
      principalIds.flatMap((id) => {
        const key = foldPrincipalId(id);
        const row =
          rows.find((member) => member.principalId === id) ??
          rows.find((member) => member.slackId === id) ??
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
      `SELECT ids.channel_id, c.is_private, c.roster_known, c.observed_at,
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
      `SELECT ids.group_id, g.group_id IS NOT NULL AS listed, COALESCE(g.roster_known, FALSE) AS roster_known, g.observed_at,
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

  async function readConversationRows(kind: "channel" | "group", id: string) {
    return q(
      kind === "group"
        ? `SELECT grp.roster_known, TRUE AS is_private, FALSE AS is_external, grp.has_confirmed_external, grp.surface,
                  roster.principal_id AS roster_principal_id,
                  member.principal_id, member.display_name, member.type, member.slack_id, member.avatar_url, member.is_bot
           FROM directory_groups grp
           LEFT JOIN directory_group_members roster
             ON roster.org_id = grp.org_id AND roster.group_id = grp.group_id
            AND grp.roster_known = TRUE AND grp.has_confirmed_external = FALSE
           LEFT JOIN directory_members member
             ON member.org_id = roster.org_id AND member.principal_id = roster.principal_id
           WHERE grp.org_id = $1 AND grp.group_id = $2
           ORDER BY roster.principal_id`
        : `SELECT channel.roster_known, channel.is_private, channel.is_external, channel.has_confirmed_external,
                  roster.principal_id AS roster_principal_id,
                  member.principal_id, member.display_name, member.type, member.slack_id, member.avatar_url, member.is_bot
           FROM directory_channels channel
           LEFT JOIN directory_channel_members roster
             ON roster.org_id = channel.org_id AND roster.channel_id = channel.channel_id
            AND channel.roster_known = TRUE AND channel.is_external = FALSE AND channel.has_confirmed_external = FALSE
           LEFT JOIN directory_members member
             ON member.org_id = roster.org_id AND member.principal_id = roster.principal_id
           WHERE channel.org_id = $1 AND channel.channel_id = $2
           ORDER BY roster.principal_id`,
      [orgId, id],
    );
  }

  async function readRoomAudienceStatus(kind: "channel" | "group", id: string): Promise<RoomAudienceStatus> {
    const rows = await readConversationRows(kind, id);
    if (!rows.length) return { status: "unlisted" };
    if (rows[0]!.is_external === true || rows[0]!.has_confirmed_external === true) return { status: "external" };
    if (rows[0]!.roster_known !== true) return { status: "listed" };
    const rosterRows = rows.filter((row) => row.roster_principal_id != null);
    if (!rosterRows.length) return { status: "listed" };
    if (rosterRows.some((row) => row.principal_id != null && row.type !== "internal")) return { status: "external" };
    if (rosterRows.some((row) => !row.principal_id && !(kind === "group" && row.surface === GENERIC_CHAT)))
      return { status: "listed", rosterIds: rosterRows.map((row) => row.roster_principal_id as string) };
    return {
      status: "internal",
      members: rosterRows.map((row) =>
        row.principal_id
          ? memberRow(row)
          : {
              principalId: row.roster_principal_id as string,
              displayName: row.roster_principal_id as string,
              type: "internal",
            },
      ),
      isPrivate: rows[0]!.is_private === true,
    };
  }

  async function readGroupRosters(groupIds: readonly string[]): Promise<Map<string, DirectoryMember[]>> {
    const rosters = new Map<string, DirectoryMember[]>();
    if (!groupIds.length) return rosters;
    const rows = await q(
      `SELECT group_row.group_id, group_row.surface, roster.principal_id AS roster_principal_id,
              member.principal_id, member.display_name, member.type, member.slack_id, member.avatar_url, member.is_bot
       FROM directory_groups group_row
       JOIN directory_group_members roster
         ON roster.org_id = group_row.org_id AND roster.group_id = group_row.group_id
       LEFT JOIN directory_members member
         ON member.org_id = roster.org_id AND member.principal_id = roster.principal_id
       WHERE group_row.org_id = $1 AND group_row.group_id = ANY($2::text[])
         AND group_row.roster_known = TRUE AND group_row.has_confirmed_external = FALSE
       ORDER BY group_row.group_id, roster.principal_id`,
      [orgId, [...groupIds]],
    );
    const incomplete = new Set<string>();
    for (const row of rows) {
      const groupId = row.group_id as string;
      if (row.principal_id) {
        rosters.set(groupId, [...(rosters.get(groupId) ?? []), memberRow(row)]);
      } else if (row.surface === GENERIC_CHAT) {
        const principalId = row.roster_principal_id as string;
        rosters.set(groupId, [
          ...(rosters.get(groupId) ?? []),
          { principalId, displayName: principalId, type: "internal" },
        ]);
      } else {
        incomplete.add(groupId);
      }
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

    async rosterCoversAudience(id, kind = "channel") {
      const rows = await q(
        kind === "group"
          ? "SELECT roster_known, has_confirmed_external FROM directory_groups WHERE org_id = $1 AND group_id = $2"
          : "SELECT roster_known, is_external, has_confirmed_external FROM directory_channels WHERE org_id = $1 AND channel_id = $2",
        [orgId, id],
      );
      return rows.length ? rosterCoversAudience(rows[0]!) : undefined;
    },

    async rosterCoverage(tenant, rooms) {
      const out = new Map<string, RosterCoverageInfo>();
      const channelIds = [
        ...new Set(rooms.filter((r) => r.surface === "slack" && r.kind !== "group").map((r) => r.id)),
      ];
      const groupMap = new Map<string, { surface: string; id: string }>();
      for (const r of rooms) {
        if (r.kind !== "channel") groupMap.set(rosterCoverageKey(r.surface, r.id), { surface: r.surface, id: r.id });
      }
      const groupRooms = [...groupMap.values()];
      if (!channelIds.length && !groupRooms.length) return { rooms: out };
      const hasSlack = rooms.some((r) => r.surface === "slack");
      const [rows, syncRows] = await Promise.all([
        pg.forTenant(tenant).q(
          `SELECT 'channel' AS kind, 'slack' AS surface, channel_id AS id, roster_known, is_external, has_confirmed_external, observed_at
           FROM directory_channels
           WHERE tenant_id = $1 AND org_id = $2 AND channel_id = ANY($3::text[])
           UNION ALL
           SELECT 'group' AS kind, g.surface, g.group_id AS id, g.roster_known, FALSE AS is_external, g.has_confirmed_external, g.observed_at
           FROM unnest($4::text[], $5::text[]) AS req(surface, group_id)
           JOIN directory_groups g
             ON g.tenant_id = $1 AND g.org_id = $2 AND g.surface = req.surface AND g.group_id = req.group_id`,
          [tenant.id, orgId, channelIds, groupRooms.map((g) => g.surface), groupRooms.map((g) => g.id)],
        ),
        hasSlack
          ? pg
              .forTenant(tenant)
              .q(
                `SELECT channels_synced_at, groups_synced_at FROM directory_sync WHERE tenant_id = $1 AND org_id = $2`,
                [tenant.id, orgId],
              )
          : Promise.resolve([]),
      ]);
      for (const row of rows) {
        const key = rosterCoverageKey(row.surface as string, row.id as string);
        const kind = row.kind as "channel" | "group";
        const covers = rosterCoversAudience(row);
        const isExternal = row.is_external === true || row.has_confirmed_external === true;
        const observed = row.observed_at != null;
        const prev = out.get(key);
        if (!prev) {
          out.set(key, { kind, covers, isExternal, observed });
        } else if (prev.kind !== "channel" && kind === "channel") {
          out.set(key, {
            kind,
            covers: prev.covers && covers,
            isExternal: prev.isExternal || isExternal,
            observed: prev.observed || observed,
          });
        } else {
          out.set(key, {
            kind: prev.kind,
            covers: prev.covers && covers,
            isExternal: prev.isExternal || isExternal,
            observed: prev.observed || observed,
          });
        }
      }
      const sync = syncRows[0];
      return {
        rooms: out,
        ...(sync?.channels_synced_at != null ? { channelsSyncedAt: Number(sync.channels_synced_at) } : {}),
        ...(sync?.groups_synced_at != null ? { groupsSyncedAt: Number(sync.groups_synced_at) } : {}),
      };
    },

    async channelMemberIds(channelId) {
      const known = await q(
        "SELECT roster_known, observed_at FROM directory_channels WHERE org_id = $1 AND channel_id = $2",
        [orgId, channelId],
      );
      if (known[0]?.roster_known !== true) return known[0]?.observed_at == null ? undefined : [];
      return rosterPrincipalIds("channel", channelId);
    },

    async channelRosters(tenant, channelIds) {
      const rosters = new Map<string, string[]>();
      if (!channelIds.length) return rosters;
      const rows = await pg.forTenant(tenant).q(
        `SELECT c.channel_id, m.principal_id
         FROM unnest($3::text[]) AS ids(channel_id)
         JOIN directory_channels c ON c.tenant_id = $1 AND c.org_id = $2 AND c.channel_id = ids.channel_id
         LEFT JOIN directory_channel_members m ON m.tenant_id = $1 AND m.org_id = $2 AND m.channel_id = c.channel_id
         WHERE c.roster_known = TRUE AND c.is_external = FALSE AND c.has_confirmed_external = FALSE`,
        [tenant.id, orgId, [...new Set(channelIds)]],
      );
      for (const row of rows) {
        const channelId = row.channel_id as string;
        const list = rosters.get(channelId) ?? [];
        if (row.principal_id != null) list.push(row.principal_id as string);
        rosters.set(channelId, list);
      }
      return rosters;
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

    async channelsByIds(tenant, channelIds) {
      if (!channelIds.length) return new Map();
      const rows = await pg
        .forTenant(tenant)
        .q(
          "SELECT channel_id, name, is_private FROM directory_channels WHERE tenant_id = $1 AND org_id = $2 AND channel_id = ANY($3::text[])",
          [tenant.id, orgId, [...new Set(channelIds)]],
        );
      return new Map(
        rows.map((row) => [
          row.channel_id as string,
          {
            channelId: row.channel_id as string,
            name: row.name as string,
            isPrivate: row.is_private as boolean,
          },
        ]),
      );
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

    roomAudienceStatus: readRoomAudienceStatus,

    async conversationMembers(kind, id) {
      const status = await readRoomAudienceStatus(kind, id);
      return status.status === "internal" ? status.members : undefined;
    },

    groupRosters: readGroupRosters,

    async listChannelsFor(principalId, channelIds) {
      if (channelIds && !channelIds.length) return [];
      const rows = await q(
        `SELECT channel_id, name, is_private, is_external FROM directory_channels c
         WHERE org_id = $1
           ${channelIds ? "AND c.channel_id = ANY($3::text[])" : ""}
           AND (is_private = FALSE OR EXISTS (
             SELECT 1 FROM directory_channel_members m
             WHERE m.org_id = c.org_id AND m.channel_id = c.channel_id AND m.principal_id = ANY($2::text[])))
         ORDER BY name_lc`,
        channelIds ? [orgId, rosterIds(principalId), [...new Set(channelIds)]] : [orgId, rosterIds(principalId)],
      );
      return rows.map(channelRow);
    },

    memberRecallRooms: createMemberRecallRooms({ pg, orgId }),

    async list() {
      const rows = await q(`SELECT ${MEMBER_COLS} FROM directory_members WHERE org_id = $1`, [orgId]);
      return rows.map(memberRow);
    },

    async people(tenant, limit) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT ${MEMBER_COLS} FROM directory_members
         WHERE org_id = $1 AND type = 'internal' AND is_bot IS NOT TRUE AND btrim(display_name) <> ''
         ORDER BY display_name_lc, principal_id LIMIT $2`,
        [orgId, limit],
      );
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
