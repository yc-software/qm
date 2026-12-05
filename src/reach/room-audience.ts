import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import type { DirectoryChannel, DirectoryMember } from "../directory/directory-store.ts";
import { canonicalPerson, foldPrincipalId } from "../directory/person.ts";
import { isSystemActor, scopeId, type Destination, type Principal, type ScopeId } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";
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
  ): Promise<{ internalRoom: boolean; members: Principal[]; publicRoom?: boolean }>;
  directoryMembersFor(ids: string[]): Promise<Map<string, DirectoryMember>>;
  directoryChannelsFor(principalId: string): Promise<DirectoryChannel[]>;
  channelRosters(tenant: Tenant, channelIds: readonly string[]): Promise<Map<string, string[]>>;
}

export function directorySlackId(member: { principalId: string; slackId?: string } | undefined): string | undefined {
  if (member?.slackId) return member.slackId;
  if (member && !member.principalId.includes("@")) return member.principalId;
  return undefined;
}

function slackChannelOf(destination: Destination | undefined): string | undefined {
  if (destination?.type !== "slack" || !destination.target) return undefined;
  return destination.target.split(":")[0] || undefined;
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
  const { internalRoom, members, publicRoom: resolvedPublic } = await app.roomAudience(capability);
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
    const callerChannelId = slackChannelOf(capability.destination);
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
  app: Pick<RoomAudienceApp, "directoryChannelsFor" | "channelRosters">,
  tenant: Tenant,
  actorId: string,
  audience: RoomAudienceResult,
  candidates: readonly DirectoryChannel[],
  preloadedActorChannels?: readonly DirectoryChannel[],
): Promise<Array<{ channel: DirectoryChannel; verdict: ChannelForRoomVerdict }>> {
  if (!candidates.length) return [];
  const actorChannels = preloadedActorChannels ?? (await app.directoryChannelsFor(actorId));
  const actorVisible = new Set(actorChannels.map((c) => c.channelId));
  const humanMembers = audience.members.filter((m) => !isSystemActor(m.id));
  const privateIds =
    !audience.inOwnPrivate && !audience.publicRoom && humanMembers.length
      ? candidates
          .filter(
            (c) =>
              actorVisible.has(c.channelId) &&
              !c.isExternal &&
              c.isPrivate !== false &&
              scopeId("channel", c.channelId) !== audience.roomScope,
          )
          .map((c) => c.channelId)
      : [];
  const rosters = privateIds.length ? await app.channelRosters(tenant, privateIds) : new Map<string, string[]>();
  return candidates.map((channel) => {
    if (!actorVisible.has(channel.channelId)) return { channel, verdict: "not_visible" as const };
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
    const allowed = new Set<string>();
    for (const id of roster) {
      allowed.add(id);
      allowed.add(foldPrincipalId(canonicalPerson(id)));
    }
    const covered = humanMembers.every((member) => {
      const dir = audience.directoryByPrincipal.get(member.id);
      return (
        allowed.has(member.id) ||
        allowed.has(foldPrincipalId(canonicalPerson(member.id))) ||
        (dir?.slackId !== undefined && allowed.has(dir.slackId)) ||
        (dir?.principalId !== undefined && allowed.has(foldPrincipalId(canonicalPerson(dir.principalId))))
      );
    });
    return { channel, verdict: covered ? ("ok" as const) : ("room_not_visible" as const) };
  });
}
