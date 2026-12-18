import { createHash } from "node:crypto";
import { type PgPool, type PoolClient, withPgTransaction } from "../persistence/pg-pool.ts";
import { SLACK } from "../surfaces/registry.ts";
import {
  normDirectoryQuery,
  type ChannelMembership,
  type DirectoryChannel,
  type DirectoryMember,
  type DirectoryStore,
} from "./directory-store.ts";

function hashRoster(rows: string[]): string {
  return createHash("sha256").update(rows.slice().sort().join("\n")).digest("hex");
}

function dedupPairs<T>(rows: T[], idOf: (r: T) => string, pidOf: (r: T) => string): T[] {
  const seen = new Map<string, Set<string>>();
  const out: T[] = [];
  for (const r of rows) {
    const id = idOf(r);
    const pid = pidOf(r);
    if (!id || !pid) continue;
    let principals = seen.get(id);
    if (!principals) seen.set(id, (principals = new Set()));
    if (!principals.has(pid)) {
      principals.add(pid);
      out.push(r);
    }
  }
  return out;
}
function dedupMemberships(rows: ChannelMembership[]): ChannelMembership[] {
  return dedupPairs(
    rows,
    (m) => m.channelId,
    (m) => m.principalId,
  );
}

export function createDirectorySync(deps: {
  q: PgPool["q"];
  pool: PgPool["pool"];
  orgId: string;
}): Pick<DirectoryStore, "replace" | "replaceChannels" | "setWorkspace" | "replaceGroups" | "upsertGroup"> {
  const { q, pool, orgId } = deps;

  async function swapIfChanged(
    hashCol: string,
    hash: string,
    syncedAt: number | undefined,
    write: (client: PoolClient, storedSyncedAt: number) => Promise<boolean | void>,
    partial = false,
    observedIds?: readonly string[],
  ): Promise<boolean> {
    const syncedAtCol = hashCol.replace(/_hash$/, "_synced_at");
    return withPgTransaction(await pool(), async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('directory'), hashtext($1))", [orgId]);
      const sync = await client.query(`SELECT ${hashCol}, ${syncedAtCol} FROM directory_sync WHERE org_id = $1`, [
        orgId,
      ]);
      const row = sync.rows[0];
      if (!partial && syncedAt !== undefined && row?.[syncedAtCol] != null && Number(row[syncedAtCol]) > syncedAt) {
        console.warn(
          `[directory] refused stale ${hashCol.replace(/_hash$/, "")} swap for ${orgId}: stamped ${Number(row[syncedAtCol]) - syncedAt}ms behind`,
        );
        return false;
      }
      if (!partial && row?.[hashCol] === hash) {
        if (syncedAt !== undefined) {
          if (observedIds?.length) {
            const [table, key] =
              hashCol === "channels_hash" ? ["directory_channels", "channel_id"] : ["directory_groups", "group_id"];
            await client.query(
              `UPDATE ${table} SET observed_at = $2 WHERE org_id = $1 AND ${key} = ANY($3::text[]) AND (observed_at IS NULL OR observed_at < $2)`,
              [orgId, syncedAt, observedIds],
            );
          }
          await client.query(
            `UPDATE directory_sync SET ${syncedAtCol} = GREATEST(COALESCE(${syncedAtCol}, 0), $2) WHERE org_id = $1`,
            [orgId, syncedAt],
          );
        }
        return true;
      }
      const complete = await write(client, Number(row?.[syncedAtCol] ?? 0));
      if (partial && complete !== true) return complete === undefined;
      const invalidHash = hashCol === "groups_hash" ? "" : null;
      await client.query(
        `INSERT INTO directory_sync (org_id, ${hashCol}, ${syncedAtCol}, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, org_id) DO UPDATE SET ${hashCol} = EXCLUDED.${hashCol},
           ${syncedAtCol} = COALESCE(EXCLUDED.${syncedAtCol}, directory_sync.${syncedAtCol}),
           updated_at = EXCLUDED.updated_at`,
        [orgId, partial || complete === false ? invalidHash : hash, partial ? null : (syncedAt ?? null), Date.now()],
      );
      return true;
    });
  }

  return {
    async replace(members, syncedAt) {
      const byId = new Map<string, DirectoryMember>();
      for (const m of members) if (m.principalId && m.type === "internal") byId.set(m.principalId, m);
      const internal = [...byId.values()];

      const hash = hashRoster(
        internal.map(
          (m) => `${m.principalId}|${m.displayName}|${m.type}|${m.slackId ?? ""}|${m.avatarUrl ?? ""}|${m.isBot ?? ""}`,
        ),
      );

      return swapIfChanged("members_hash", hash, syncedAt, async (client) => {
        await client.query("DELETE FROM directory_members WHERE org_id = $1", [orgId]);
        if (internal.length) {
          await client.query(
            `INSERT INTO directory_members (org_id, principal_id, display_name, display_name_lc, type, slack_id, avatar_url, is_bot)
             SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::boolean[])`,
            [
              orgId,
              internal.map((m) => m.principalId),
              internal.map((m) => m.displayName),
              internal.map((m) => normDirectoryQuery(m.displayName)),
              internal.map((m) => m.type),
              internal.map((m) => m.slackId ?? null),
              internal.map((m) => m.avatarUrl ?? null),
              internal.map((m) => m.isBot ?? null),
            ],
          );
        }
      });
    },

    async replaceChannels(
      channels,
      channelMembers,
      syncedAt,
      channelRosterIds,
      revocations = [],
      partial = false,
      channelObservedIds,
    ) {
      if (partial && (syncedAt === undefined || !Number.isFinite(syncedAt) || channelMembers === undefined))
        return false;
      const byId = new Map<string, DirectoryChannel>();
      for (const c of channels) if (c.channelId && c.name) byId.set(c.channelId, c);
      let list = [...byId.values()];
      const listedIds = new Set(list.map((channel) => channel.channelId));
      const observed = new Set(
        channelMembers === undefined ? [] : (channelObservedIds ?? [...listedIds]).filter((id) => listedIds.has(id)),
      );
      let rosterIds =
        channelMembers === undefined
          ? undefined
          : new Set((channelRosterIds ?? [...listedIds]).filter((channelId) => observed.has(channelId)));
      let membershipRows =
        channelMembers === undefined
          ? undefined
          : dedupMemberships(channelMembers).filter((member) => rosterIds!.has(member.channelId));
      let revokedRows = dedupMemberships(revocations).filter((member) => listedIds.has(member.channelId));
      const channelsPart = list.map((c) => `${c.channelId}|${c.name}|${c.isPrivate ? 1 : 0}|${c.isExternal ? 1 : 0}`);
      const membersPart =
        membershipRows === undefined
          ? []
          : [
              "rosters",
              ...[...observed].map((channelId) => `o:${channelId}`),
              ...[...rosterIds!].map((channelId) => `r:${channelId}`),
              ...membershipRows.map((m) => `m:${m.channelId}|${m.principalId}`),
              ...revokedRows.map((m) => `x:${m.channelId}|${m.principalId}`),
            ];
      const hash = hashRoster([...channelsPart, ...membersPart]);

      return swapIfChanged(
        "channels_hash",
        hash,
        syncedAt,
        async (client, storedSyncedAt) => {
          const protectedRows = await client.query(
            "SELECT channel_id FROM directory_channels WHERE org_id = $1 AND (observed_at > $2 OR (observed_at = $2 AND ($3 OR NOT roster_known) AND channel_id = ANY($5::text[]))) AND (NOT $3 OR channel_id = ANY($4::text[]))",
            [orgId, syncedAt ?? null, partial, [...listedIds], [...(rosterIds ?? [])]],
          );
          const protectedIds = new Set(protectedRows.rows.map((row) => row.channel_id as string));
          if (partial && storedSyncedAt >= syncedAt!) {
            const stored = await client.query(
              "SELECT channel_id FROM directory_channels WHERE org_id = $1 AND channel_id = ANY($2::text[])",
              [orgId, [...listedIds]],
            );
            if (stored.rowCount !== listedIds.size) {
              console.warn(
                `[directory] refused live observation of ${[...listedIds].join(",")} for ${orgId}: a sync stamped ${storedSyncedAt - syncedAt!}ms later does not list every pushed channel`,
              );
              return false;
            }
          }
          list = list.filter((channel) => !protectedIds.has(channel.channelId));
          if (partial && !list.length) return;
          rosterIds = rosterIds && new Set([...rosterIds].filter((id) => !protectedIds.has(id)));
          membershipRows = membershipRows?.filter((member) => !protectedIds.has(member.channelId));
          revokedRows = revokedRows.filter((member) => !protectedIds.has(member.channelId));
          const retainedIds = [...listedIds, ...protectedIds];
          const channelIds = list.map((channel) => channel.channelId);
          if (!partial) {
            await client.query(
              "DELETE FROM directory_channels WHERE org_id = $1 AND NOT (channel_id = ANY($2::text[]))",
              [orgId, retainedIds],
            );
            await client.query(
              "DELETE FROM directory_channel_members WHERE org_id = $1 AND NOT (channel_id = ANY($2::text[]))",
              [orgId, retainedIds],
            );
          }
          if (list.length) {
            await client.query(
              `WITH updated AS (
             INSERT INTO directory_channels (org_id, channel_id, name, name_lc, is_private, is_external, roster_known, observed_at)
             SELECT $1, rows.*, CASE WHEN rows.channel_id = ANY($8::text[]) THEN $9::bigint END FROM unnest($2::text[], $3::text[], $4::text[], $5::boolean[], $6::boolean[], $7::boolean[]) AS rows(channel_id)
             ON CONFLICT (tenant_id, org_id, channel_id) DO UPDATE SET
               name = EXCLUDED.name,
               name_lc = EXCLUDED.name_lc,
               is_private = EXCLUDED.is_private,
               is_external = EXCLUDED.is_external,
               roster_known = EXCLUDED.roster_known OR (EXCLUDED.observed_at IS NULL AND directory_channels.roster_known AND (directory_channels.is_external, directory_channels.is_private) = (EXCLUDED.is_external, EXCLUDED.is_private)),
               observed_at = COALESCE(EXCLUDED.observed_at, CASE WHEN (directory_channels.is_external, directory_channels.is_private) <> (EXCLUDED.is_external, EXCLUDED.is_private) THEN $9 END, directory_channels.observed_at)
             RETURNING channel_id, roster_known)
             DELETE FROM directory_channel_members m USING updated
             WHERE m.org_id = $1 AND m.channel_id = updated.channel_id
               AND (updated.channel_id = ANY($8::text[]) OR NOT updated.roster_known)`,
              [
                orgId,
                channelIds,
                list.map((c) => c.name),
                list.map((c) => normDirectoryQuery(c.name)),
                list.map((c) => !!c.isPrivate),
                list.map((c) => !!c.isExternal),
                list.map((c) => rosterIds?.has(c.channelId) ?? false),
                [...observed],
                syncedAt ?? Date.now(),
              ],
            );
            if (membershipRows?.length) {
              await client.query(
                `INSERT INTO directory_channel_members (org_id, channel_id, principal_id)
               SELECT $1, * FROM unnest($2::text[], $3::text[])`,
                [orgId, membershipRows.map((m) => m.channelId), membershipRows.map((m) => m.principalId)],
              );
            }
          }
          if (revokedRows.length) {
            await client.query(
              `DELETE FROM directory_channel_members member
             USING unnest($2::text[], $3::text[]) AS revoked(channel_id, principal_id)
             WHERE member.org_id = $1 AND member.channel_id = revoked.channel_id
               AND member.principal_id = revoked.principal_id`,
              [orgId, revokedRows.map((m) => m.channelId), revokedRows.map((m) => m.principalId)],
            );
          }
          return partial || protectedIds.size === 0;
        },
        partial,
        [...observed],
      );
    },

    async setWorkspace(meta) {
      await q(
        `INSERT INTO directory_meta (org_id, workspace_url, app_icon_url, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, org_id) DO UPDATE SET workspace_url = EXCLUDED.workspace_url,
           app_icon_url = COALESCE(EXCLUDED.app_icon_url, directory_meta.app_icon_url), updated_at = EXCLUDED.updated_at`,
        [orgId, meta.workspaceUrl, meta.appIconUrl, Date.now()],
      );
    },

    async replaceGroups(groupMembers, syncedAt = Date.now(), groupIds, groupRosterIds, groupObservedIds) {
      const allRows = dedupPairs(
        groupMembers,
        (m) => m.groupId,
        (m) => m.principalId,
      );
      const listedIds = [...new Set((groupIds ?? allRows.map((member) => member.groupId)).filter(Boolean))];
      const listed = new Set(listedIds);
      const observed = new Set((groupObservedIds ?? listedIds).filter((id) => listed.has(id)));
      const rosterIds = [...new Set((groupRosterIds ?? listedIds).filter((id) => observed.has(id)))];
      const rostered = new Set(rosterIds);
      const rows = allRows.filter((member) => rostered.has(member.groupId));
      const hash = hashRoster([
        ...listedIds.map((id) => `g:${id}`),
        ...[...observed].map((id) => `o:${id}`),
        ...rosterIds.map((id) => `r:${id}`),
        ...rows.map((member) => `m:${member.groupId}|${member.principalId}`),
      ]);

      return swapIfChanged(
        "groups_hash",
        hash,
        syncedAt,
        async (client) => {
          const newer = await client.query(
            "SELECT group_id FROM directory_groups WHERE org_id = $1 AND surface = $2 AND (observed_at > $3 OR (observed_at = $3 AND NOT roster_known AND group_id = ANY($4::text[])))",
            [orgId, SLACK, syncedAt, rosterIds],
          );
          const protectedIds = new Set(newer.rows.map((r) => String(r.group_id)));
          const writableIds = [...observed].filter((id) => !protectedIds.has(id));
          const writableRows = rows.filter((r) => !protectedIds.has(r.groupId));
          await client.query(
            `WITH dropped AS (
             DELETE FROM directory_groups WHERE org_id = $1 AND surface = $3 AND NOT (group_id = ANY($2::text[]))
             RETURNING group_id)
           DELETE FROM directory_group_members WHERE org_id = $1 AND group_id IN (SELECT group_id FROM dropped)`,
            [orgId, [...listedIds, ...protectedIds], SLACK],
          );
          if (observed.size < listed.size) {
            await client.query(
              `INSERT INTO directory_groups (org_id, group_id, roster_known, surface)
               SELECT $1, id, FALSE, $3 FROM unnest($2::text[]) AS id
               ON CONFLICT (tenant_id, org_id, group_id) DO NOTHING`,
              [orgId, listedIds.filter((id) => !observed.has(id)), SLACK],
            );
          }
          if (writableIds.length) {
            await client.query(
              `INSERT INTO directory_groups (org_id, group_id, roster_known, surface, observed_at)
             SELECT $1, *, $4::text, $5::bigint FROM unnest($2::text[], $3::boolean[])
             ON CONFLICT (tenant_id, org_id, group_id) DO UPDATE SET
               roster_known = EXCLUDED.roster_known, observed_at = EXCLUDED.observed_at`,
              [orgId, writableIds, writableIds.map((id) => rostered.has(id)), SLACK, syncedAt],
            );
          }
          await client.query("DELETE FROM directory_group_members WHERE org_id = $1 AND group_id = ANY($2::text[])", [
            orgId,
            writableIds,
          ]);
          if (writableRows.length) {
            await client.query(
              `INSERT INTO directory_group_members (org_id, group_id, principal_id)
             SELECT $1, * FROM unnest($2::text[], $3::text[])`,
              [orgId, writableRows.map((m) => m.groupId), writableRows.map((m) => m.principalId)],
            );
          }
          return protectedIds.size === 0;
        },
        false,
        [...observed],
      );
    },

    async upsertGroup(groupId, principalIds, surface, observedAt) {
      const ids = new Set(principalIds?.filter(Boolean));
      const known = principalIds !== undefined;
      if (!groupId || (observedAt === undefined && !ids.size)) return false;
      return withPgTransaction(await pool(), async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('directory'), hashtext($1))", [orgId]);
        const roster = await client.query(
          `SELECT g.roster_known, g.observed_at, m.principal_id FROM directory_groups g
           LEFT JOIN directory_group_members m USING (tenant_id, org_id, group_id)
           WHERE g.org_id = $1 AND g.group_id = $2`,
          [orgId, groupId],
        );
        const prior = roster.rows[0];
        const previous = roster.rows.flatMap((r) => (r.principal_id ? [String(r.principal_id)] : []));
        const sameRoster =
          prior?.roster_known === known && ids.size === previous.length && previous.every((id) => ids.has(id));
        const sameStampConflict = prior?.observed_at != null && Number(prior.observed_at) === observedAt && !sameRoster;
        if (
          prior?.observed_at != null &&
          (observedAt === undefined ||
            Number(prior.observed_at) > observedAt ||
            (sameStampConflict && !prior.roster_known && known))
        )
          return sameRoster;
        if (!prior && surface === SLACK && observedAt !== undefined) {
          const newer = await client.query(
            "SELECT 1 FROM directory_sync WHERE org_id = $1 AND groups_synced_at >= $2",
            [orgId, observedAt],
          );
          if (newer.rowCount) return false;
        }
        if (sameRoster) {
          if (observedAt !== undefined)
            await client.query("UPDATE directory_groups SET observed_at = $3 WHERE org_id = $1 AND group_id = $2", [
              orgId,
              groupId,
              observedAt,
            ]);
          return true;
        }
        const persistKnown = known && !sameStampConflict;
        await client.query(
          `INSERT INTO directory_groups (org_id, group_id, roster_known, surface, observed_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, org_id, group_id) DO UPDATE SET roster_known = EXCLUDED.roster_known, observed_at = EXCLUDED.observed_at`,
          [orgId, groupId, persistKnown, surface, observedAt ?? null],
        );
        await client.query("DELETE FROM directory_group_members WHERE org_id = $1 AND group_id = $2", [orgId, groupId]);
        await client.query(
          `INSERT INTO directory_group_members (org_id, group_id, principal_id)
           SELECT $1, $2, * FROM unnest($3::text[])`,
          [orgId, groupId, persistKnown ? [...ids] : []],
        );
        if (surface === SLACK)
          await client.query(
            "UPDATE directory_sync SET groups_hash = '', updated_at = $2 WHERE org_id = $1 AND groups_hash IS NOT NULL",
            [orgId, Date.now()],
          );
        return !sameStampConflict || !known;
      });
    },
  };
}
