import type { WebClient } from "@slack/web-api";
import type { SurfaceContextQuery, SurfaceSearchRoom } from "../reach/reach.ts";
import { forEachConcurrent } from "../util/async.ts";
import { swallow, swallowAs } from "../util/errors.ts";
import { isAllInternalRoom, ROSTER_FETCH_CONCURRENCY, type Directory } from "./directory.ts";
import { type ChannelMeta, isExternallyShared, isSameWorkspaceChannel, isSameWorkspacePublicChannel } from "./lib.ts";

export type LiveSearchFloor =
  { kind: "unconnected" } | { kind: "dm" } | { kind: "public" } | { kind: "private"; requiredMembers: Set<string> };

export type SharedRoomFloor = Exclude<LiveSearchFloor, { kind: "unconnected" | "dm" }>;

function dmPeerOf(ch: ChannelMeta | undefined): string | undefined {
  return ch?.is_im ? ch.user || ch.name || undefined : undefined;
}

export function createSearchFloor(deps: { directory: Directory }) {
  const { directory } = deps;
  const ownTeamId = () => directory.ownTeamId || undefined;

  async function resolveMembers(
    client: any,
    channel: string,
    info: ChannelMeta,
    externalAllowed: boolean,
  ): Promise<Set<string> | null> {
    const ids = externalAllowed
      ? await directory.channelMemberIds(client, channel)
      : await directory.internalChannelMembers(client, channel, { info, authz: "surface-context" });
    return ids ? new Set(ids) : null;
  }

  async function closedRoomFloor(
    client: any,
    callerChannel: string | undefined,
    callerInfo: ChannelMeta | undefined,
    room: SurfaceSearchRoom | undefined,
    externalAllowed: boolean,
  ): Promise<SharedRoomFloor> {
    if (room?.kind === "public" || room?.unmappedMembers === true) return { kind: "public" };
    const teamId = ownTeamId();
    const requiredMembers = new Set((room?.requiredSlackIds ?? []).filter(Boolean));
    if (callerChannel) {
      if (
        !callerInfo ||
        !isSameWorkspaceChannel(callerInfo, teamId) ||
        isSameWorkspacePublicChannel(callerInfo, teamId) ||
        !(callerInfo.is_private === true || callerInfo.is_mpim === true)
      ) {
        return { kind: "public" };
      }
      try {
        const liveCurrent = await resolveMembers(client, callerChannel, callerInfo, externalAllowed);
        if (!liveCurrent?.size) return { kind: "public" };
        for (const id of liveCurrent) requiredMembers.add(id);
      } catch (err) {
        swallow("slack: caller room members", err);
        return { kind: "public" };
      }
    }
    return requiredMembers.size ? { kind: "private", requiredMembers } : { kind: "public" };
  }

  async function resolveSearchFloor(
    client: any,
    callerChannel: string,
    callerInfo: ChannelMeta,
    q: SurfaceContextQuery,
    userClient: WebClient,
    hasViewerToken: boolean,
    externalAllowed: boolean,
  ): Promise<LiveSearchFloor> {
    const teamId = ownTeamId();
    if (
      callerInfo.is_im === true &&
      !callerInfo.is_mpim &&
      typeof callerInfo.user === "string" &&
      callerInfo.user.length > 0 &&
      (!q.searchRoom || q.searchRoom.kind === "dm")
    ) {
      let speakerMatches = typeof q.viewerSlackId === "string" && q.viewerSlackId === callerInfo.user;
      if (speakerMatches) {
        try {
          const dmMembers = new Set(await directory.channelMemberIds(client, callerChannel));
          if (dmMembers.size !== 1 || !dmMembers.has(callerInfo.user)) speakerMatches = false;
        } catch (err) {
          swallow("slack: live search dm members", err);
          speakerMatches = false;
        }
      }
      const auth = (await userClient.auth.test()) as { user_id?: string; team_id?: string };
      const tokenTeamOk = !teamId || auth.team_id === teamId;
      const tokenUserOk = typeof auth.user_id === "string" && auth.user_id === callerInfo.user;
      if (!tokenTeamOk) return { kind: "unconnected" };
      if (hasViewerToken && (!tokenUserOk || !speakerMatches)) return { kind: "unconnected" };
      if (speakerMatches && tokenUserOk) return { kind: "dm" };
      return { kind: "public" };
    }
    return closedRoomFloor(client, callerChannel, callerInfo, q.searchRoom, externalAllowed);
  }

  async function resolveChannelReadFloor(
    client: any,
    room: SurfaceSearchRoom,
    externalAllowed: boolean,
  ): Promise<SharedRoomFloor> {
    const callerInfo = room.callerChannelId
      ? await directory
          .getChannelInfo(client, room.callerChannelId)
          .catch(swallowAs("slack: caller room info", undefined))
      : undefined;
    return closedRoomFloor(client, room.callerChannelId, callerInfo, room, externalAllowed);
  }

  async function channelAllowedInFloor(
    client: any,
    targetChannelId: string,
    targetInfo: ChannelMeta | undefined,
    floor: SharedRoomFloor,
    callerChannelId: string | undefined,
    externalAllowed: boolean,
  ): Promise<boolean> {
    const teamId = ownTeamId();
    if (!targetInfo || !isSameWorkspaceChannel(targetInfo, teamId) || targetInfo.is_im) return false;
    if (callerChannelId && targetChannelId === callerChannelId) return true;
    if (isSameWorkspacePublicChannel(targetInfo, teamId)) {
      return (
        externalAllowed ||
        (await isAllInternalRoom(directory, client, targetChannelId, {
          info: targetInfo,
          authz: "surface-context",
        }).catch(swallowAs("slack: live search match room gate", false)))
      );
    }
    if (floor.kind !== "private" || !(targetInfo.is_private === true || targetInfo.is_mpim === true)) return false;
    if (!floor.requiredMembers.size) return false;
    let targetMembers: Set<string> | null;
    try {
      targetMembers = await resolveMembers(client, targetChannelId, targetInfo, externalAllowed);
    } catch (err) {
      return swallowAs("slack: live search match members", false)(err);
    }
    if (!targetMembers) return false;
    for (const memberId of floor.requiredMembers) {
      if (!targetMembers.has(memberId)) return false;
    }
    return true;
  }

  async function filterSearchMatches<T extends { channel?: unknown }>(
    client: any,
    userClient: WebClient,
    matches: readonly T[],
    floor: Exclude<LiveSearchFloor, { kind: "unconnected" }>,
    callerChannel: string,
    callerInfo: ChannelMeta,
    externalAllowed: boolean,
  ): Promise<T[]> {
    const teamId = ownTeamId();
    const allowedChannels = new Map<string, boolean>();
    const allowedDmUsers = new Map<string, boolean>();
    if (floor.kind === "dm") {
      const channelQueue = [
        ...new Set(
          matches.flatMap((m) => {
            const ch = m?.channel as ChannelMeta | undefined;
            return ch && isSameWorkspaceChannel(ch, teamId) && !dmPeerOf(ch) && ch.id ? [ch.id] : [];
          }),
        ),
      ];
      await forEachConcurrent(channelQueue, ROSTER_FETCH_CONCURRENCY, async (id) => {
        let info = await directory
          .getChannelInfo(client, id)
          .catch(swallowAs("slack: live search dm channel info", undefined));
        if (!info) {
          info = await userClient.conversations
            .info({ channel: id })
            .then(
              (r: any) => r.channel as ChannelMeta | undefined,
              swallowAs("slack: live search dm viewer channel info", undefined),
            );
        }
        if (!isSameWorkspaceChannel(info, teamId)) {
          allowedChannels.set(id, false);
          return;
        }
        allowedChannels.set(
          id,
          externalAllowed ||
            (await isAllInternalRoom(directory, client, id, { info, authz: "surface-context" }).catch(
              swallowAs("slack: live search match room gate", false),
            )),
        );
      });
      if (!externalAllowed) {
        const dmUserQueue = [
          ...new Set(
            matches.flatMap((m) => {
              const ch = m?.channel as ChannelMeta | undefined;
              const peer = ch && !isExternallyShared(ch) ? dmPeerOf(ch) : undefined;
              return peer ? [peer] : [];
            }),
          ),
        ];
        await forEachConcurrent(dmUserQueue, ROSTER_FETCH_CONCURRENCY, async (user) => {
          const { actor, ok, restricted } = await directory.classifyUserCached(client, user);
          allowedDmUsers.set(user, ok && !actor.isExternalGuest && !restricted);
        });
      }
    } else {
      const channelQueue = [
        ...new Set(
          matches.flatMap((m) => {
            const ch = m?.channel as ChannelMeta | undefined;
            if (!ch?.id || ch.id === callerChannel) return [];
            if (ch.is_im || !isSameWorkspaceChannel(ch, teamId)) return [];
            if (floor.kind === "public" && (ch.is_private || ch.is_mpim || ch.is_group)) return [];
            return [ch.id];
          }),
        ),
      ];
      await forEachConcurrent(channelQueue, ROSTER_FETCH_CONCURRENCY, async (id) => {
        const hitInfo = await directory
          .getChannelInfo(client, id)
          .catch(swallowAs("slack: live search match info", undefined));
        allowedChannels.set(
          id,
          await channelAllowedInFloor(client, id, hitInfo, floor, callerChannel, externalAllowed),
        );
      });
    }
    return matches.filter((m) => {
      const ch = m?.channel as ChannelMeta | undefined;
      if (!ch || isExternallyShared(ch)) return false;
      if (floor.kind === "dm") {
        if (teamId && ch.context_team_id && ch.context_team_id !== teamId) return false;
        const peer = dmPeerOf(ch);
        if (peer) return externalAllowed || allowedDmUsers.get(peer) === true;
        return Boolean(ch.id && allowedChannels.get(ch.id) === true);
      }
      if (!ch.id || ch.is_im || !isSameWorkspaceChannel(ch, teamId)) return false;
      if (ch.id === callerChannel && !callerInfo.is_im) return true;
      return allowedChannels.get(ch.id) === true;
    });
  }

  return {
    resolveSearchFloor,
    resolveChannelReadFloor,
    channelAllowedInFloor,
    filterSearchMatches,
  };
}
