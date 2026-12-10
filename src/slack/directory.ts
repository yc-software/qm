import { companySlackActor, type ExternalSlackAccess } from "./external-access.ts";
import {
  type ActorAssertion,
  type CachedUser,
  type ChannelMeta,
  type SlackIdentityMode,
  type SlackUser,
  allInternalChannelMembers,
  directoryChannelMembers,
  classifyUser,
  createRefreshCoalescer,
  isConfirmedExternalSlackUser,
  createUserCache,
  externalMarker,
  isExternallyShared,
  isReservedMentionName,
  probeIdentityMode,
  resolveChannelMembership,
  setMentionIndex,
  slackUserTimezone,
  sleep,
} from "./lib.ts";
import { forEachConcurrent } from "../util/async.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";

export interface BotIdentity {
  ownTeamId: string;
  botUserId: string;
  ownBotId: string;
  botHandle: string;
  ownWorkspaceUrl: string;
  identityMode: SlackIdentityMode;
}

interface UserSnapshot {
  byId: Map<string, CachedUser>;
  fetchedAt: number;
}

interface ChannelRow {
  channelId: string;
  name: string;
  isPrivate?: boolean;
  isExternal?: boolean;
  hasConfirmedExternal?: boolean;
}
interface ChannelMembershipRow {
  channelId: string;
  principalId: string;
}
type ChannelInvalidations = ReadonlyMap<string, ReadonlySet<string>>;
interface GroupMembershipRow {
  groupId: string;
  principalId: string;
}
interface ChannelRef {
  id: string;
  name: string;
  info: ChannelMeta;
}

type RosterKind = {
  plural: string;
  authz: string;
  item: string;
  limit?: number;
  requireComplete?: boolean;
  stopOnExternal?: boolean | "confirmed";
};

type RoomGateOptions = {
  info?: ChannelMeta;
  authz?: string;
};

const MEMBERS_PAGE_LIMIT = 200;
export const ROSTER_FETCH_CONCURRENCY = 4;
const ROOM_GATE_TTL_MS = 5_000;

async function internalRoomMembersUncached(
  getChannelInfo: Directory["getChannelInfo"],
  fetchMembers: (client: any, channel: string, info: ChannelMeta, authz: string) => Promise<string[] | null>,
  client: any,
  channel: string,
  opts: RoomGateOptions = {},
): Promise<string[] | null> {
  const info = opts.info ?? (await getChannelInfo(client, channel));
  if (!info) throw new Error("Slack mirror room lookup unavailable");
  if (isExternallyShared(info)) return null;
  return fetchMembers(client, channel, info, opts.authz ?? "room-access");
}

export async function isAllInternalRoom(
  directory: Pick<Directory, "getChannelInfo" | "allInternalRosters" | "isAllInternalRoom">,
  client: any,
  channel: string,
  opts: RoomGateOptions = {},
): Promise<boolean> {
  if (directory.isAllInternalRoom) return directory.isAllInternalRoom(client, channel, opts);
  const members = await internalRoomMembersUncached(
    directory.getChannelInfo,
    async (c, ch, info, authz) =>
      (
        await directory.allInternalRosters(c, [{ id: ch, info }], {
          plural: "rooms",
          authz,
          item: "room",
          requireComplete: true,
        })
      ).get(ch) ?? null,
    client,
    channel,
    opts,
  );
  return members !== null;
}

export interface Directory {
  readonly ownTeamId?: string;
  getUserSnapshot(client: any): Promise<{ byId: Map<string, CachedUser>; fetchedAt: number } | undefined>;
  forceDirectorySync(client: any, invalidateChannelId?: string, invalidatePrincipalId?: string): Promise<void>;
  classifyUserCached(client: any, userId: string | undefined): Promise<CachedUser & { ok: boolean }>;
  classifyActor(client: any, userId: string): Promise<ActorAssertion>;
  getChannelInfo(client: any, channel: string): Promise<ChannelMeta | undefined>;
  channelMemberIds(client: any, channel: string): Promise<string[]>;
  internalChannelMembers(client: any, channel: string, opts?: RoomGateOptions): Promise<string[] | null>;
  channelMembership(
    client: any,
    channel: string,
    actor: ActorAssertion,
    actorSlackId: string | undefined,
    info: ChannelMeta | undefined,
    observedAt?: number,
  ): Promise<{
    audience: ActorAssertion[];
    publishMembers?: ActorAssertion[];
    slackIdsByPrincipal?: Map<string, string>;
  }>;
  allInternalRosters(
    client: any,
    refs: ReadonlyArray<{ id: string; info?: ChannelMeta }>,
    kind: RosterKind,
  ): Promise<Map<string, string[]>>;
  isAllInternalRoom?(client: any, channel: string, opts?: RoomGateOptions): Promise<boolean>;
  syncForUnseenGroup(client: any, groupId: string): void;
  resolveAutoIdentityMode(client: any): Promise<SlackIdentityMode>;
}

export function createDirectory(deps: {
  externalAccess?: ExternalSlackAccess;
  core: SlackCoreClient;
  ids: BotIdentity;
  userSnapshotTtlMs?: number;
  channelMembersTtlMs?: number;
  syncRetryMs?: number;
  maxPrivateChannels?: number;
  userCacheTtlMs?: number;
  coreSingleton?: boolean;
}): Directory {
  const { core, ids } = deps;
  const CORE_SINGLETON = deps.coreSingleton !== false;
  const USER_SNAPSHOT_TTL_MS = deps.userSnapshotTtlMs ?? 5 * 60_000;
  const CHANNEL_MEMBERS_TTL_MS = deps.channelMembersTtlMs ?? 30 * 60_000;
  const SYNC_RETRY_MS = deps.syncRetryMs ?? 30_000;
  const MAX_PRIVATE_CHANNELS = deps.maxPrivateChannels ?? Infinity;
  const userCache = createUserCache(deps.userCacheTtlMs ? { ttlMs: deps.userCacheTtlMs } : {});

  let userSnapshot: UserSnapshot | undefined;
  let userSnapshotInFlight: Promise<UserSnapshot> | undefined;

  function classify(user: SlackUser | undefined): CachedUser {
    const actor = deps.externalAccess
      ? companySlackActor(user, deps.externalAccess)
      : classifyUser(user, ids.ownTeamId, ids.identityMode, core.invitedExternal);
    const confirmedExternal = deps.externalAccess
      ? Boolean(
          user &&
          !user.deleted &&
          !user.is_bot &&
          (user.is_restricted ||
            user.is_ultra_restricted ||
            user.is_stranger ||
            (user.team_id && !deps.externalAccess.companyTeamIds?.includes(user.team_id)) ||
            ((user.profile?.email ?? "").includes("@") && actor.isExternalGuest)),
        )
      : isConfirmedExternalSlackUser(user, ids.ownTeamId);
    const timezone = slackUserTimezone(user);
    const avatarUrl = user?.profile?.image_72;
    return {
      actor,
      ...(user?.is_restricted || user?.is_ultra_restricted ? { restricted: true } : {}),
      ...(confirmedExternal ? { confirmedExternal: true } : {}),
      ...(timezone ? { timezone } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  }

  async function refreshUserSnapshot(client: any): Promise<UserSnapshot> {
    const fetchedAt = Date.now();
    const byId = new Map<string, CachedUser>();
    const mentionIndex = new Map<string, string>();
    const ambiguousNames = new Set<string>();
    const indexName = (name: string | undefined, id: string): void => {
      const key = (name ?? "").trim().toLowerCase();
      if (!key || isReservedMentionName(key) || ambiguousNames.has(key)) return;
      const existing = mentionIndex.get(key);
      if (existing && existing !== id) {
        mentionIndex.delete(key);
        ambiguousNames.add(key);
        return;
      }
      mentionIndex.set(key, id);
    };
    let missingEmails = 0;
    for await (const res of client.paginate("users.list", { limit: 1000 }) as AsyncIterable<any>) {
      for (const u of (res.members ?? []) as SlackUser[]) {
        if (!u?.id || u.id === ids.botUserId) continue;
        const classified = classify(u);
        const { actor } = classified;
        if (ids.identityMode === "email" && !u.is_bot && actor.externalId === u.id && u.team_id === ids.ownTeamId)
          missingEmails++;
        byId.set(u.id, classified);
        if (!u.deleted) {
          indexName(u.name, u.id);
          indexName(u.profile?.display_name, u.id);
          indexName(u.real_name, u.id);
        }
      }
    }
    if (CORE_SINGLETON) setMentionIndex(mentionIndex);
    if (missingEmails > 0) {
      console.warn(
        `[slack] email identity mode: ${missingEmails} own-team member(s) have no visible email (missing users:read.email scope?) — they fail closed to guest`,
      );
    }
    return { byId, fetchedAt };
  }

  async function listBotChannels(
    client: any,
  ): Promise<{ publicChannels: ChannelRef[]; privateChannels: ChannelRef[] }> {
    const publicChannels: ChannelRef[] = [];
    const privateChannels: ChannelRef[] = [];
    for await (const res of client.paginate("conversations.list", {
      types: "public_channel,private_channel",
      exclude_archived: true,
      limit: 1000,
    }) as AsyncIterable<any>) {
      for (const c of (res.channels ?? []) as Array<{
        id?: string;
        name?: string;
        is_member?: boolean;
        is_private?: boolean;
        is_ext_shared?: boolean;
        is_pending_ext_shared?: boolean;
      }>) {
        if (!c?.id || !c?.name || !c.is_member) continue;
        if (c.is_private) {
          privateChannels.push({
            id: c.id,
            name: c.name,
            info: { is_private: true, is_ext_shared: c.is_ext_shared, is_pending_ext_shared: c.is_pending_ext_shared },
          });
        } else {
          publicChannels.push({
            id: c.id,
            name: c.name,
            info: { is_private: false, is_ext_shared: c.is_ext_shared, is_pending_ext_shared: c.is_pending_ext_shared },
          });
        }
      }
    }
    return { publicChannels, privateChannels };
  }

  async function fetchChannelMemberIds(client: any, channel: string): Promise<string[]> {
    const memberIds: string[] = [];
    for await (const res of client.paginate("conversations.members", {
      channel,
      limit: MEMBERS_PAGE_LIMIT,
    }) as AsyncIterable<any>) {
      if (!Array.isArray(res.members)) throw new Error("Slack member list unavailable");
      for (const id of res.members) if (id !== ids.botUserId) memberIds.push(id);
    }
    return memberIds;
  }

  async function allInternalRosters(
    client: any,
    refs: ReadonlyArray<{ id: string; info?: ChannelMeta }>,
    kind: RosterKind,
  ): Promise<Map<string, string[]>> {
    const eligible = refs.filter((ref) => !isExternallyShared(ref.info));
    const classified = await allClassifiedRosters(client, eligible, { ...kind, stopOnExternal: true });
    const rosters = new Map<string, string[]>();
    for (const ref of eligible) {
      const roster = classified.get(ref.id);
      if (!roster) continue;
      const internalIds = allInternalChannelMembers(roster.actors, roster.complete, ref.info);
      if (internalIds) rosters.set(ref.id, internalIds);
    }
    return rosters;
  }

  async function allClassifiedRosters(
    client: any,
    refs: ReadonlyArray<{ id: string; info?: ChannelMeta }>,
    kind: RosterKind,
  ): Promise<
    Map<string, { actors: ActorAssertion[]; memberIds: string[]; complete: boolean; confirmedExternal: boolean }>
  > {
    const rosters = new Map<
      string,
      { actors: ActorAssertion[]; memberIds: string[]; complete: boolean; confirmedExternal: boolean }
    >();
    const limit = kind.limit ?? Infinity;
    const slice = refs.slice(0, limit);
    if (refs.length > slice.length) {
      console.error(
        `[slack-plugin] ${refs.length} ${kind.plural} exceed the cap (${limit}); ${refs.length - slice.length} omitted from ${kind.authz} authorization`,
      );
    }
    await forEachConcurrent(slice, ROSTER_FETCH_CONCURRENCY, async (ref) => {
      let memberIds: string[];
      try {
        memberIds = await fetchChannelMemberIds(client, ref.id);
      } catch (err) {
        if (kind.requireComplete) throw err;
        console.error("%s", `[slack-plugin] members fetch failed for ${kind.item} ${ref.id}:`, errMessage(err));
        return;
      }
      const actors: ActorAssertion[] = [];
      let complete = true;
      let confirmedExternal = false;
      for (const id of memberIds) {
        const { actor, ok, confirmedExternal: memberExternal } = await classifyRosterMember(client, id);
        actors.push(actor);
        const isConfirmedExternal = ok && memberExternal;
        if (isConfirmedExternal) confirmedExternal = true;
        if (!ok) {
          if (kind.requireComplete) throw new Error("Slack mirror member classification unavailable");
          complete = false;
        }
        if (kind.stopOnExternal === "confirmed" ? isConfirmedExternal : kind.stopOnExternal && actor.isExternalGuest)
          break;
      }
      rosters.set(ref.id, { actors, memberIds, complete, confirmedExternal });
    });
    return rosters;
  }

  async function computeChannelMembership(
    client: any,
    publicChannels: ChannelRef[],
    privateChannels: ChannelRef[],
    invalidations: ChannelInvalidations,
  ): Promise<{
    channelMembers: ChannelMembershipRow[];
    channelRosterIds: string[];
    channelRevocations: ChannelMembershipRow[];
    channelExternalIds: Set<string>;
  }> {
    const refs = [...publicChannels, ...privateChannels];
    const channelMembers: ChannelMembershipRow[] = [];
    const channelRosterIds: string[] = [];
    const channelExternalIds = new Set<string>();
    const channelRevocations = [...invalidations].flatMap(([channelId, principalIds]) =>
      [...principalIds].map((principalId) => ({ channelId, principalId })),
    );
    const rosters = await allClassifiedRosters(client, refs, {
      plural: "channels",
      authz: "channel",
      item: "channel",
      limit: publicChannels.length + Math.min(privateChannels.length, MAX_PRIVATE_CHANNELS),
    });
    for (const channel of refs) {
      const roster = rosters.get(channel.id);
      if (roster?.confirmedExternal) channelExternalIds.add(channel.id);
      const internalIds = roster && directoryChannelMembers(roster.actors, roster.complete, channel.info);
      if (!internalIds) continue;
      const revoked = invalidations.get(channel.id);
      channelRosterIds.push(channel.id);
      for (const principalId of internalIds) {
        if (!revoked?.has(principalId)) channelMembers.push({ channelId: channel.id, principalId });
      }
    }
    return { channelMembers, channelRosterIds, channelRevocations, channelExternalIds };
  }

  async function listBotGroupDms(client: any) {
    const groups: Array<{ id: string; info: ChannelMeta }> = [];
    for await (const res of client.paginate("conversations.list", {
      types: "mpim",
      exclude_archived: true,
      limit: 1000,
    }) as AsyncIterable<any>) {
      for (const c of (res.channels ?? []) as Array<ChannelMeta & { id?: string }>) {
        if (c?.id && c.is_member) groups.push({ id: c.id, info: c });
      }
    }
    return groups;
  }

  async function computeGroupMembership(
    client: any,
    groups: Array<{ id: string; info: ChannelMeta }>,
  ): Promise<{ groupMembers: GroupMembershipRow[]; groupRosterIds: string[]; groupExternalIds: string[] }> {
    const groupMembers: GroupMembershipRow[] = [];
    const groupRosterIds: string[] = [];
    const groupExternalIds: string[] = [];
    const eligible: Array<{ id: string; info: ChannelMeta }> = [];
    for (const group of groups) {
      if (isExternallyShared(group.info)) groupExternalIds.push(group.id);
      else eligible.push(group);
    }
    const rosters = await allClassifiedRosters(client, eligible, {
      plural: "group DMs",
      authz: "group-DM-send",
      item: "group DM",
      stopOnExternal: "confirmed",
    });
    for (const group of eligible) {
      const roster = rosters.get(group.id);
      if (!roster) continue;
      if (roster.confirmedExternal) {
        groupExternalIds.push(group.id);
        continue;
      }
      const internalIds = allInternalChannelMembers(roster.actors, roster.complete, group.info);
      if (!internalIds) continue;
      groupRosterIds.push(group.id);
      for (const pid of internalIds) groupMembers.push({ groupId: group.id, principalId: pid });
    }
    return { groupMembers, groupRosterIds, groupExternalIds };
  }

  let lastFullRosterFetchAt: number | undefined;
  const seenGroupIds = new Set<string>();

  async function fetchChannels(
    client: any,
    invalidations: ChannelInvalidations,
    targetChannelIds?: ReadonlySet<string>,
  ): Promise<{
    channels: ChannelRow[];
    listing?: ChannelRow[];
    partialChannels: boolean;
    channelMembers?: ChannelMembershipRow[];
    channelRosterIds?: string[];
    channelRevocations?: ChannelMembershipRow[];
    groupMembers?: GroupMembershipRow[];
    groupIds?: string[];
    groupRosterIds?: string[];
    groupObservedIds?: string[];
    groupExternalIds?: string[];
    fetchedAt: number;
    groupsFetchedAt?: number;
    fullRosterFetchedAt?: number;
  } | null> {
    const fetchedAt = Date.now();
    let listed: { publicChannels: ChannelRef[]; privateChannels: ChannelRef[] };
    try {
      listed = await listBotChannels(client);
    } catch (err) {
      console.error("[slack-plugin] channel list failed:", errMessage(err));
      return null;
    }
    const refs = [...listed.publicChannels, ...listed.privateChannels];
    const targets = targetChannelIds && refs.filter((c) => targetChannelIds.has(c.id));
    const missingTargets = targets && targets.length !== targetChannelIds?.size;
    const partialChannels = !!targets?.length;
    const fullRefresh =
      !targetChannelIds?.size &&
      (lastFullRosterFetchAt === undefined || fetchedAt - lastFullRosterFetchAt >= CHANNEL_MEMBERS_TTL_MS);
    const computed =
      fullRefresh || partialChannels
        ? await computeChannelMembership(
            client,
            listed.publicChannels.filter((channel) => fullRefresh || targetChannelIds?.has(channel.id)),
            listed.privateChannels.filter((channel) => fullRefresh || targetChannelIds?.has(channel.id)),
            invalidations,
          )
        : undefined;
    const listing = refs.map((channel) => ({
      channelId: channel.id,
      name: channel.name,
      ...(channel.info.is_private ? { isPrivate: true } : {}),
      ...(isExternallyShared(channel.info) ? { isExternal: true } : {}),
      ...(computed?.channelExternalIds.has(channel.id) ? { hasConfirmedExternal: true } : {}),
    }));
    let groups:
      | {
          groupMembers: GroupMembershipRow[];
          groupIds: string[];
          groupRosterIds: string[];
          groupObservedIds?: string[];
          groupExternalIds: string[];
          groupsFetchedAt: number;
        }
      | undefined;
    if (fullRefresh || missingTargets) {
      try {
        const groupsFetchedAt = Date.now();
        const listedGroups = await listBotGroupDms(client);
        const selected = fullRefresh ? listedGroups : listedGroups.filter((group) => targetChannelIds?.has(group.id));
        const groupIds = listedGroups.map((group) => group.id);
        for (const id of groupIds) seenGroupIds.add(id);
        groups = {
          ...(await computeGroupMembership(client, selected)),
          groupIds,
          groupsFetchedAt,
          groupObservedIds: fullRefresh ? undefined : selected.map((g) => g.id),
        };
      } catch (err) {
        console.error("[slack-plugin] group-DM list failed:", errMessage(err));
      }
    }
    return {
      channels: partialChannels ? listing.filter((c) => targetChannelIds!.has(c.channelId)) : listing,
      listing: partialChannels && missingTargets ? listing : undefined,
      ...computed,
      partialChannels,
      fetchedAt,
      ...groups,
      fullRosterFetchedAt: fullRefresh ? fetchedAt : undefined,
    };
  }

  async function pushDirectory(
    snap: UserSnapshot,
    client: any,
    invalidations: ChannelInvalidations = new Map(),
    targetChannelIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    if (!CORE_SINGLETON) return true;
    let pushed: boolean | null;
    try {
      pushed = await core.holdDirectorySync(`${ids.ownTeamId}:${ids.botUserId}`, async (lost) => {
        let lostFlag = false;
        void lost.then(() => {
          lostFlag = true;
        });
        return crawlAndPush(snap, client, invalidations, () => lostFlag, targetChannelIds);
      });
    } catch (err) {
      console.error("[slack-plugin] directory sync lease failed:", errMessage(err));
      return false;
    }
    if (pushed === null) {
      console.log("[slack-plugin] directory sync skipped: the sync lease is held elsewhere");
      return false;
    }
    return pushed;
  }

  async function crawlAndPush(
    snap: UserSnapshot,
    client: any,
    invalidations: ChannelInvalidations,
    leaseLost: () => boolean,
    targetChannelIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    const members = [...snap.byId.entries()]
      .filter(([, u]) => !u.actor.isExternalGuest)
      .map(([slackId, u]) => {
        const a = u.actor;
        return {
          principalId: a.externalId,
          displayName: a.displayName ?? a.externalId,
          type: "internal" as const,
          ...(slackId && slackId !== a.externalId ? { slackId } : {}),
          ...(u.avatarUrl ? { avatarUrl: u.avatarUrl } : {}),
          isBot: a.isBot === true,
        };
      });
    const fetched = await fetchChannels(client, invalidations, targetChannelIds);
    if (leaseLost()) {
      console.error("[slack-plugin] directory sync lease lost mid-crawl — discarding the crawl");
      return false;
    }
    if (!members.length && !(fetched && fetched.channels.length)) return false;
    const appIconUrl = await client.bots
      .info({ bot: ids.ownBotId })
      .then(
        (res: any) => res.bot?.icons?.image_72 as string | undefined,
        swallowAs("slack: bots.info for the app icon", undefined),
      );
    try {
      const applied = await core.pushDirectory({
        members,
        membersSyncedAt: snap.fetchedAt,
        ...(fetched
          ? {
              channels: fetched.channels,
              partialChannels: fetched.partialChannels,
              channelMembers: fetched.channelMembers,
              channelRosterIds: fetched.channelRosterIds,
              channelRevocations: fetched.channelRevocations,
              channelsSyncedAt: fetched.fetchedAt,
              ...(fetched.groupMembers
                ? {
                    groupMembers: fetched.groupMembers,
                    groupIds: fetched.groupIds,
                    groupRosterIds: fetched.groupRosterIds,
                    groupObservedIds: fetched.groupObservedIds,
                    ...(fetched.groupExternalIds?.length ? { groupExternalIds: fetched.groupExternalIds } : {}),
                    groupsSyncedAt: fetched.groupsFetchedAt,
                  }
                : {}),
            }
          : {}),
        ...(ids.ownWorkspaceUrl ? { workspaceUrl: ids.ownWorkspaceUrl } : {}),
        ...(appIconUrl ? { appIconUrl } : {}),
      });
      if (
        applied &&
        fetched?.listing &&
        !(await core.pushDirectory({ channels: fetched.listing, channelsSyncedAt: fetched.fetchedAt }))
      )
        return false;
      if (applied && fetched?.fullRosterFetchedAt !== undefined) lastFullRosterFetchAt = fetched.fullRosterFetchedAt;
      if (!applied) console.warn("[slack-plugin] directory push refused by the store (stale stamp) — will retry");
      return fetched !== null && applied;
    } catch (err) {
      console.error("[slack-plugin] directory push failed:", errMessage(err));
      return false;
    }
  }

  async function getUserSnapshot(client: any): Promise<UserSnapshot | undefined> {
    if (!ids.ownTeamId) return undefined;
    const snap = userSnapshot;
    const stale = !snap || Date.now() - snap.fetchedAt >= USER_SNAPSHOT_TTL_MS;
    if (stale && !userSnapshotInFlight) {
      userSnapshotInFlight = refreshUserSnapshot(client)
        .then(async (s) => {
          userSnapshot = s;
          await pushDirectory(s, client);
          return s;
        })
        .finally(() => {
          userSnapshotInFlight = undefined;
        });
      userSnapshotInFlight.catch(swallowAs("slack: user snapshot refresh", undefined));
    }
    if (snap) return snap;
    try {
      return await userSnapshotInFlight;
    } catch {
      return undefined;
    }
  }

  let directorySyncClient: any;
  const invalidatedChannelMembers = new Map<string, Set<string>>();
  const targetedChannelIds = new Set<string>();
  let fullDirectorySyncRequested = false;
  let syncRetryTimer: NodeJS.Timeout | undefined;
  function scheduleSyncRetry(): void {
    if (syncRetryTimer) return;
    syncRetryTimer = setTimeout(() => {
      syncRetryTimer = undefined;
      void coalescedDirectorySync().catch(swallowAs("slack: directory sync retry", undefined));
    }, SYNC_RETRY_MS);
    syncRetryTimer.unref?.();
  }
  const coalescedDirectorySync = createRefreshCoalescer(async () => {
    const fullSync = fullDirectorySyncRequested;
    fullDirectorySyncRequested = false;
    const scheduledTargets = new Set(targetedChannelIds);
    const targets = fullSync || !scheduledTargets.size ? undefined : scheduledTargets;
    if (!targets) lastFullRosterFetchAt = undefined;
    const snap = userSnapshot ?? (await getUserSnapshot(directorySyncClient));
    const pendingInvalidations = new Map(
      [...invalidatedChannelMembers].map(([channelId, principalIds]) => [channelId, new Set(principalIds)]),
    );
    if (snap && (await pushDirectory(snap, directorySyncClient, pendingInvalidations, targets))) {
      for (const channelId of scheduledTargets) targetedChannelIds.delete(channelId);
      for (const [channelId, principalIds] of pendingInvalidations) {
        const current = invalidatedChannelMembers.get(channelId);
        for (const principalId of principalIds) current?.delete(principalId);
        if (!current?.size) invalidatedChannelMembers.delete(channelId);
      }
    } else {
      if (fullSync) fullDirectorySyncRequested = true;
      if (fullDirectorySyncRequested || targetedChannelIds.size || invalidatedChannelMembers.size) scheduleSyncRetry();
    }
  });

  const roomGateCache = new Map<string, { memberIds: string[] | null; at: number }>();
  const roomGateInFlight = new Map<string, Promise<string[] | null>>();
  let roomGateVersion = 0;

  async function checkInternalChannelMembers(
    client: any,
    channel: string,
    opts: RoomGateOptions = {},
  ): Promise<string[] | null> {
    if (isExternallyShared(opts.info)) {
      roomGateVersion++;
      roomGateCache.set(channel, { memberIds: null, at: Date.now() });
      roomGateInFlight.delete(channel);
      return null;
    }
    const cached = roomGateCache.get(channel);
    if (cached && Date.now() - cached.at <= ROOM_GATE_TTL_MS) return cached.memberIds;
    const inflight = roomGateInFlight.get(channel);
    if (inflight) return inflight;
    const version = roomGateVersion;
    const promise = internalRoomMembersUncached(
      getChannelInfo,
      async (c, ch, info, authz) => {
        const classified = await allClassifiedRosters(c, [{ id: ch, info }], {
          plural: "rooms",
          authz,
          item: "room",
          requireComplete: true,
          stopOnExternal: true,
        });
        const roster = classified.get(ch);
        if (!roster || !allInternalChannelMembers(roster.actors, roster.complete, info)) return null;
        return roster.memberIds;
      },
      client,
      channel,
      opts,
    )
      .then((memberIds) => {
        if (roomGateVersion === version) roomGateCache.set(channel, { memberIds, at: Date.now() });
        return memberIds;
      })
      .finally(() => {
        if (roomGateInFlight.get(channel) === promise) roomGateInFlight.delete(channel);
      });
    roomGateInFlight.set(channel, promise);
    return promise;
  }

  async function checkAllInternalRoom(client: any, channel: string, opts: RoomGateOptions = {}): Promise<boolean> {
    return (await checkInternalChannelMembers(client, channel, opts)) !== null;
  }

  function forceDirectorySync(
    client: any,
    invalidateChannelId?: string,
    invalidatePrincipalId?: string,
  ): Promise<void> {
    roomGateVersion++;
    if (invalidateChannelId) {
      roomGateCache.delete(invalidateChannelId);
      roomGateInFlight.delete(invalidateChannelId);
    } else {
      roomGateCache.clear();
      roomGateInFlight.clear();
    }
    directorySyncClient = client;
    if (!invalidateChannelId) fullDirectorySyncRequested = true;
    if (invalidateChannelId && invalidatePrincipalId) {
      const principals = invalidatedChannelMembers.get(invalidateChannelId) ?? new Set<string>();
      principals.add(invalidatePrincipalId);
      invalidatedChannelMembers.set(invalidateChannelId, principals);
    }
    if (invalidateChannelId) targetedChannelIds.add(invalidateChannelId);
    return coalescedDirectorySync();
  }

  function syncForUnseenGroup(client: any, groupId: string): void {
    if (seenGroupIds.has(groupId)) return;
    seenGroupIds.add(groupId);
    void forceDirectorySync(client).catch(swallowAs("slack: unseen group-DM directory sync", undefined));
  }

  async function classifyUserCached(
    client: any,
    userId: string | undefined,
  ): Promise<CachedUser & { ok: boolean; confirmedExternal: boolean }> {
    const cached = userId === undefined ? undefined : userCache.get(userId);
    if (!userSnapshot && cached) return { ...cached, ok: true, confirmedExternal: Boolean(cached.confirmedExternal) };
    const snapshot = await getUserSnapshot(client);
    const fromSnapshot = userId === undefined ? undefined : snapshot?.byId.get(userId);
    if (fromSnapshot) return { ...fromSnapshot, ok: true, confirmedExternal: Boolean(fromSnapshot.confirmedExternal) };
    if (cached) return { ...cached, ok: true, confirmedExternal: Boolean(cached.confirmedExternal) };
    try {
      const user = (await client.users.info({ user: userId })).user as SlackUser | undefined;
      const classified = classify(user);
      if (ids.ownTeamId && userId !== undefined) userCache.set(userId, classified);
      return { ...classified, ok: true, confirmedExternal: Boolean(classified.confirmedExternal) };
    } catch {
      return { actor: { externalId: userId ?? "", isExternalGuest: true }, ok: false, confirmedExternal: false };
    }
  }

  async function classifyActor(client: any, userId: string): Promise<ActorAssertion> {
    return (await classifyUserCached(client, userId)).actor;
  }

  async function classifyRosterMember(client: any, id: string) {
    const member = await classifyUserCached(client, id);
    return member.restricted ? { ...member, actor: { ...member.actor, isExternalGuest: true } } : member;
  }

  async function getChannelInfo(client: any, channel: string): Promise<ChannelMeta | undefined> {
    try {
      return (await client.conversations.info({ channel })).channel as ChannelMeta;
    } catch {
      return undefined;
    }
  }

  async function channelMembership(
    client: any,
    channel: string,
    actor: ActorAssertion,
    actorSlackId: string | undefined,
    info: ChannelMeta | undefined,
    observedAt?: number,
  ): Promise<{
    audience: ActorAssertion[];
    publishMembers?: ActorAssertion[];
    slackIdsByPrincipal?: Map<string, string>;
  }> {
    const groupObservedAt = observedAt ?? Date.now();
    let membership: Awaited<ReturnType<typeof resolveChannelMembership>>;
    try {
      const memberIds = await fetchChannelMemberIds(client, channel);
      membership = await resolveChannelMembership({
        memberIds,
        actor,
        actorSlackId,
        info,
        classify: (id) => classifyRosterMember(client, id),
      });
    } catch {
      membership = { audience: [actor, externalMarker()] };
    }
    if (CORE_SINGLETON && !deps.externalAccess && !actor.isBot) {
      if (info?.is_mpim) {
        if (
          !(await core.registerGroupRoster(
            channel,
            membership.publishMembers?.map((member) => member.externalId),
            groupObservedAt,
            membership.confirmedExternal || isExternallyShared(info),
          ))
        )
          throw new Error("Slack group membership was not persisted before admission");
        return membership;
      }
      if (!info?.name || typeof info.is_private !== "boolean" || info.is_member === false || observedAt === undefined)
        return { audience: [actor, externalMarker()] };
      const memberIds = membership.directoryMemberIds;
      const applied = await core.pushDirectory({
        channels: [
          {
            channelId: channel,
            name: info.name,
            isPrivate: info.is_private,
            isExternal: isExternallyShared(info),
            ...(membership.confirmedExternal ? { hasConfirmedExternal: true } : {}),
          },
        ],
        channelMembers: (memberIds ?? []).map((principalId) => ({ channelId: channel, principalId })),
        channelRosterIds: memberIds ? [channel] : [],
        channelsSyncedAt: observedAt,
        partialChannels: true,
      });
      if (!applied) throw new Error("Slack channel membership was not persisted before admission");
    }
    return membership;
  }

  async function resolveAutoIdentityMode(client: any): Promise<SlackIdentityMode> {
    for (let attempt = 1; ; attempt++) {
      try {
        let sawOwnTeamHuman = false;
        for await (const res of client.paginate("users.list", { limit: 1000 }) as AsyncIterable<{
          members?: SlackUser[];
        }>) {
          const evidence = probeIdentityMode(res.members ?? [], ids.ownTeamId);
          if (evidence === "email") return "email";
          if (evidence === "slack-id") sawOwnTeamHuman = true;
        }
        return sawOwnTeamHuman ? "slack-id" : "email";
      } catch (err) {
        if (attempt >= 3) {
          throw new Error(
            `identity-mode probe failed after ${attempt} attempts (${errMessage(err)}) — refusing to start rather than guess the principal keying; set SLACK_IDENTITY_EMAIL=1 or =0 to skip the probe`,
            { cause: err },
          );
        }
        await sleep(attempt * 2000);
      }
    }
  }

  return {
    get ownTeamId() {
      return ids.ownTeamId;
    },
    getUserSnapshot,
    forceDirectorySync,
    classifyUserCached,
    classifyActor,
    getChannelInfo,
    channelMemberIds: fetchChannelMemberIds,
    internalChannelMembers: checkInternalChannelMembers,
    channelMembership,
    allInternalRosters,
    isAllInternalRoom: checkAllInternalRoom,
    syncForUnseenGroup,
    resolveAutoIdentityMode,
  };
}
