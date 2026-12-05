import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import type { ChannelMembershipFacts, DirectoryChannel, DirectoryMember } from "../directory/directory-store.ts";
import { directorySlackId, personKey, personKeys } from "../directory/person.ts";
import type { Tenant } from "../tenants/context.ts";
import { PROJECT_GROUP_PREFIX } from "../projects/project-store.ts";
import { isSystemActor, parseScopeId, scopeId, type Destination, type Principal, type ScopeId } from "../types.ts";
import { swallow } from "../util/errors.ts";

export interface SurfaceSearchRoom {
  kind: "dm" | "public" | "private";
  callerChannelId?: string;
  requiredSlackIds?: string[];
  unmappedMembers?: boolean;
}

export interface ResolvedRoomAudience {
  internalRoom: boolean;
  inOwnPrivate: boolean;
  publicRoom: boolean;
  roomScope?: ScopeId;
  members: Principal[];
  viewerSlackId?: string;
  searchRoom?: SurfaceSearchRoom;
}

export interface RoomAudienceResult extends ResolvedRoomAudience {
  directoryByPrincipal: ReadonlyMap<string, Pick<DirectoryMember, "principalId" | "slackId">>;
}

export type ChannelForRoomVerdict = "ok" | "not_visible" | "room_not_visible" | "external";

export interface RoomAudienceApp {
  roomAudience(
    capability: CapabilityClaims,
  ): Promise<{ internalRoom: boolean; members: Principal[]; publicRoom?: boolean; linkedChannelId?: string }>;
  directoryMembersFor(ids: string[]): Promise<Map<string, DirectoryMember>>;
  channelMemberships(channelIds: readonly string[], principalId: string): Promise<Map<string, ChannelMembershipFacts>>;
  channelRosters(tenant: Tenant, channelIds: readonly string[]): Promise<Map<string, string[]>>;
}

function slackChannelOf(
  destination: Destination | undefined,
  roomScope: ScopeId | undefined,
  linkedChannelId: string | undefined,
): string | undefined {
  if (destination?.type === "slack" && destination.target) return destination.target.split(":")[0] || undefined;
  if (destination?.type === "group" && destination.target) {
    const id = destination.target.split(":")[0];
    if (id && !id.startsWith(PROJECT_GROUP_PREFIX)) return id;
  }
  if (linkedChannelId) return linkedChannelId;
  if (roomScope) {
    const { kind, ref } = parseScopeId(roomScope);
    if (kind === "channel" && ref) return ref;
    if (kind === "group" && ref && !ref.startsWith(PROJECT_GROUP_PREFIX)) return ref;
  }
  return undefined;
}

export async function resolveRoomAudience(
  app: Pick<RoomAudienceApp, "roomAudience" | "directoryMembersFor">,
  capability: CapabilityClaims,
  logContext = "room-audience: directory lookup",
): Promise<RoomAudienceResult> {
  const denied: RoomAudienceResult = {
    internalRoom: false,
    inOwnPrivate: false,
    publicRoom: true,
    members: [],
    directoryByPrincipal: new Map(),
  };
  const { inOwnPrivate, roomScope } = selfReadAudience(capability, capability.actorId);
  const { internalRoom, members, publicRoom: resolvedPublic, linkedChannelId } = await app.roomAudience(capability);
  if (!internalRoom) return denied;
  const publicRoom = !inOwnPrivate && resolvedPublic !== false;
  const needsMembers = !inOwnPrivate && !publicRoom;
  const ids = [
    ...new Set(
      [capability.actorId, ...(needsMembers ? members.map((m) => m.id) : [])].filter((id) => !isSystemActor(id)),
    ),
  ];
  let directoryByPrincipal: ReadonlyMap<string, Pick<DirectoryMember, "principalId" | "slackId">> = new Map();
  let lookupFailed = false;
  if (ids.length) {
    try {
      directoryByPrincipal = await app.directoryMembersFor(ids);
    } catch (err) {
      swallow(logContext, err);
      lookupFailed = true;
    }
  }
  const viewerSlackId = directorySlackId(directoryByPrincipal.get(capability.actorId));
  let searchRoom: SurfaceSearchRoom;
  if (inOwnPrivate) {
    searchRoom = { kind: "dm" };
  } else {
    const callerChannelId = slackChannelOf(capability.destination, roomScope, linkedChannelId);
    const caller = callerChannelId ? { callerChannelId } : {};
    if (publicRoom) {
      searchRoom = { kind: "public", ...caller };
    } else if (lookupFailed) {
      searchRoom = { kind: "private", ...caller, unmappedMembers: true };
    } else {
      const required = new Set<string>();
      let unmappedMembers = false;
      for (const member of members) {
        if (isSystemActor(member.id)) continue;
        const slackId = directorySlackId(directoryByPrincipal.get(member.id));
        if (slackId) required.add(slackId);
        else unmappedMembers = true;
      }
      searchRoom = {
        kind: "private",
        ...caller,
        ...(required.size ? { requiredSlackIds: [...required] } : {}),
        ...(unmappedMembers ? { unmappedMembers: true } : {}),
      };
    }
  }
  return {
    internalRoom: true,
    inOwnPrivate,
    publicRoom,
    ...(roomScope ? { roomScope } : {}),
    members,
    ...(viewerSlackId ? { viewerSlackId } : {}),
    searchRoom,
    directoryByPrincipal,
  };
}

export async function checkChannelsForRoom(
  app: Pick<RoomAudienceApp, "channelMemberships" | "channelRosters">,
  tenant: Tenant,
  actorId: string,
  audience: RoomAudienceResult,
  candidates: readonly DirectoryChannel[],
  preloadedActorChannels?: readonly DirectoryChannel[],
): Promise<Array<{ channel: DirectoryChannel; verdict: ChannelForRoomVerdict }>> {
  if (!candidates.length) return [];
  const preloadedIds = preloadedActorChannels ? new Set(preloadedActorChannels.map((c) => c.channelId)) : undefined;
  const needActorMembership = preloadedIds
    ? []
    : candidates.filter((c) => c.isPrivate !== false).map((c) => c.channelId);
  const memberships = needActorMembership.length
    ? await app.channelMemberships(needActorMembership, actorId)
    : new Map<string, ChannelMembershipFacts>();
  const actorCanSee = (c: DirectoryChannel) =>
    preloadedIds
      ? preloadedIds.has(c.channelId)
      : c.isPrivate === false || memberships.get(c.channelId)?.member === true;
  const humanMembers = audience.members.filter((m) => !isSystemActor(m.id));
  const privateIds =
    !audience.inOwnPrivate && !audience.publicRoom && humanMembers.length
      ? candidates
          .filter(
            (c) =>
              actorCanSee(c) &&
              !c.isExternal &&
              c.isPrivate !== false &&
              scopeId("channel", c.channelId) !== audience.roomScope,
          )
          .map((c) => c.channelId)
      : [];
  const rosters = privateIds.length ? await app.channelRosters(tenant, privateIds) : new Map<string, string[]>();
  return candidates.map((channel) => {
    if (!actorCanSee(channel)) return { channel, verdict: "not_visible" as const };
    if (channel.isExternal) return { channel, verdict: "external" as const };
    if (
      audience.inOwnPrivate ||
      scopeId("channel", channel.channelId) === audience.roomScope ||
      channel.isPrivate === false
    )
      return { channel, verdict: "ok" as const };
    if (audience.publicRoom || !humanMembers.length) return { channel, verdict: "room_not_visible" as const };
    const roster = rosters.get(channel.channelId);
    if (!roster?.length) return { channel, verdict: "room_not_visible" as const };
    const allowed = new Set(roster.map(personKey).filter(Boolean));
    const covered = humanMembers.every((member) => {
      for (const key of personKeys(audience.directoryByPrincipal.get(member.id), member.id)) {
        if (allowed.has(key)) return true;
      }
      return false;
    });
    return { channel, verdict: covered ? ("ok" as const) : ("room_not_visible" as const) };
  });
}

export async function verifySurfaceChannelAccess(
  app: RoomAudienceApp & { directoryChannelsFor(principalId: string): Promise<DirectoryChannel[]> },
  tenant: Tenant,
  capability: CapabilityClaims,
  channelId: string,
  logContext: string,
  preResolvedAudience?: RoomAudienceResult,
): Promise<"ok" | "internal_audience_required" | Exclude<ChannelForRoomVerdict, "ok">> {
  const audience = preResolvedAudience ?? (await resolveRoomAudience(app, capability, logContext));
  if (!audience.internalRoom) return "internal_audience_required";
  const actorChannels = await app.directoryChannelsFor(capability.actorId);
  const channel = actorChannels.find((c) => c.channelId === channelId);
  if (!channel) return "not_visible";
  return (await checkChannelsForRoom(app, tenant, capability.actorId, audience, [channel], actorChannels))[0]!.verdict;
}
