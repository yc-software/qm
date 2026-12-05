import type { SlackRateLimitNotice } from "./rate-limit-notice.ts";
import { SHARED_SLACK_HISTORY_LIMIT, slackHistoryRateLimitMessage } from "./history-rate-limit.ts";
import type { SlackHistoryReader } from "./history.ts";
import { errText, swallow, swallowAs } from "../util/errors.ts";
import { WebClient } from "@slack/web-api";
import {
  type ChannelMeta,
  type RecentMessage,
  type SlackFile,
  buildContextWindow,
  isExternallyShared,
  isSameWorkspaceChannel,
  isSameWorkspacePublicChannel,
  openConversationFor,
  parseDeliveryTarget,
  slackFileName,
  stageSlackFiles,
} from "./lib.ts";
import { SLACK_AUTH_ERRORS, type SlackHistoryMessage, parseMessageList, slackErrorCode } from "./payloads.ts";
import type { SlackCoreClient, SurfaceContextRequest } from "../api/slack-core-client.ts";
import type { SurfaceContextQuery, SurfaceSearchRoom } from "../reach/reach.ts";
import { samePerson } from "../directory/person.ts";
import { isAllInternalRoom, ROSTER_FETCH_CONCURRENCY, type Directory } from "./directory.ts";
import { slackMessageContent } from "./message-content.ts";
import {
  type ConversationSerializer,
  type SlackPeople,
  RECENT_HISTORY_LIMIT,
  RECENT_THREAD_LIMIT,
} from "./conversation-view.ts";

export function createSurfaceContextFulfiller(deps: {
  rateLimitNotice?: SlackRateLimitNotice;
  core: SlackCoreClient;
  directory: Directory;
  serializer: ConversationSerializer;
  externalParticipantsEnabled(): Promise<boolean>;
  externalAccess?: boolean;
  botToken: string;
  trustedFileHost?: string;
  userToken?: string;
  clientOptions: Record<string, unknown>;
  readHistory?: SlackHistoryReader;
  historyClient?: any;
  historyLimit?: number;
  historyRateLimitOptions?: { managed?: boolean; setupUrl?: string };
}): { fulfillSurfaceContext(client: any, r: SurfaceContextRequest): Promise<void> } {
  const { core, directory, serializer, botToken, trustedFileHost, userToken, clientOptions } = deps;

  const managed = deps.historyRateLimitOptions?.managed === true;
  const ownTeamId = () => directory.ownTeamId || undefined;

  type LiveSearchFloor =
    { kind: "unconnected" } | { kind: "dm" } | { kind: "public" } | { kind: "private"; requiredMembers: Set<string> };

  async function liveMembersOf(client: any, channel: string): Promise<Set<string>> {
    if (directory.channelMemberIds) return new Set(await directory.channelMemberIds(client, channel));
    if (typeof client?.paginate === "function") {
      const members = new Set<string>();
      for await (const res of client.paginate("conversations.members", { channel, limit: 200 }) as AsyncIterable<any>) {
        if (!Array.isArray(res.members)) throw new Error("Slack member list unavailable");
        for (const id of res.members) if (id && id !== directory.botUserId) members.add(id);
      }
      return members;
    }
    throw new Error("Slack channel membership lookup unavailable");
  }

  async function resolveSearchFloor(
    client: any,
    callerChannel: string,
    callerInfo: ChannelMeta,
    q: SurfaceContextQuery,
    userClient: WebClient,
    hasViewerToken: boolean,
  ): Promise<LiveSearchFloor> {
    const teamId = ownTeamId();
    if (
      callerInfo.is_im === true &&
      !callerInfo.is_mpim &&
      typeof callerInfo.user === "string" &&
      callerInfo.user.length > 0 &&
      (!q.searchRoom || q.searchRoom.kind === "dm")
    ) {
      let speakerMatches = false;
      if (typeof q.viewerSlackId === "string" && q.viewerSlackId) {
        speakerMatches = q.viewerSlackId === callerInfo.user;
      } else if (typeof q.viewer === "string" && q.viewer) {
        const peer = await directory.classifyUserCached(client, callerInfo.user);
        speakerMatches =
          peer.ok &&
          !peer.actor.isExternalGuest &&
          !peer.restricted &&
          (callerInfo.user === q.viewer || samePerson(peer.actor.externalId, q.viewer));
      }
      if (speakerMatches && (directory.channelMemberIds || typeof client?.paginate === "function")) {
        try {
          const dmMembers = await liveMembersOf(client, callerChannel);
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
    return closedRoomFloor(client, callerChannel, callerInfo, q.searchRoom);
  }

  async function closedRoomFloor(
    client: any,
    callerChannel: string | undefined,
    callerInfo: ChannelMeta | undefined,
    room: SurfaceSearchRoom | undefined,
  ): Promise<Exclude<LiveSearchFloor, { kind: "unconnected" | "dm" }>> {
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
        const liveCurrent = await liveMembersOf(client, callerChannel);
        if (!liveCurrent.size) return { kind: "public" };
        for (const id of liveCurrent) requiredMembers.add(id);
      } catch (err) {
        swallow("slack: caller room members", err);
        return { kind: "public" };
      }
    }
    return requiredMembers.size ? { kind: "private", requiredMembers } : { kind: "public" };
  }

  async function resolveChannelReadFloor(
    client: any,
    room: SurfaceSearchRoom,
  ): Promise<Exclude<LiveSearchFloor, { kind: "unconnected" | "dm" }>> {
    const callerInfo = room.callerChannelId
      ? await directory
          .getChannelInfo(client, room.callerChannelId)
          .catch(swallowAs("slack: caller room info", undefined))
      : undefined;
    return closedRoomFloor(client, room.callerChannelId, callerInfo, room);
  }

  async function forEachBounded<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    await Promise.all(
      Array.from({ length: Math.min(ROSTER_FETCH_CONCURRENCY, queue.length) }, async () => {
        for (;;) {
          const item = queue.pop();
          if (item === undefined) return;
          await fn(item);
        }
      }),
    );
  }

  async function channelAllowedInFloor(
    client: any,
    targetChannelId: string,
    targetInfo: ChannelMeta | undefined,
    floor: Exclude<LiveSearchFloor, { kind: "unconnected" | "dm" }>,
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
    let targetMembers: Set<string>;
    try {
      targetMembers = await liveMembersOf(client, targetChannelId);
    } catch (err) {
      return swallowAs("slack: live search match members", false)(err);
    }
    for (const memberId of floor.requiredMembers) {
      if (!targetMembers.has(memberId)) return false;
    }
    return (
      externalAllowed ||
      (await isAllInternalRoom(directory, client, targetChannelId, {
        info: targetInfo,
        authz: "surface-context",
      }).catch(swallowAs("slack: live search match room gate", false)))
    );
  }

  async function fulfillLiveSearch(
    client: any,
    callerChannel: string,
    callerInfo: ChannelMeta,
    q: SurfaceContextQuery,
    count: number,
    post: (body: unknown) => Promise<void>,
  ): Promise<void> {
    const viewerToken = typeof q.viewerToken === "string" && q.viewerToken ? q.viewerToken : undefined;
    const token = viewerToken || userToken;
    if (!token) {
      await post({ messages: [], liveSearch: "unconnected" });
      return;
    }
    try {
      const userClient = new WebClient(token, { ...clientOptions });
      const floor = await resolveSearchFloor(client, callerChannel, callerInfo, q, userClient, Boolean(viewerToken));
      if (floor.kind === "unconnected") {
        await post({ messages: [], liveSearch: "unconnected" });
        return;
      }
      const res = await userClient.search.messages({
        query: q.searchAll!,
        count: floor.kind === "dm" ? Math.min(count, 100) : 100,
      });
      const matches = res.messages?.matches ?? [];
      const externalAllowed = await deps.externalParticipantsEnabled();
      const teamId = ownTeamId();
      const dmPeerOf = (ch: { is_im?: boolean; user?: string; name?: string } | undefined): string | undefined =>
        ch?.is_im ? ch.user || ch.name || undefined : undefined;
      const allowedChannels = new Map<string, boolean>();
      const allowedDmUsers = new Map<string, boolean>();
      if (floor.kind === "dm") {
        const channelQueue = [
          ...new Set(
            matches.flatMap((m) => {
              const ch = m?.channel as ChannelMeta | undefined;
              return ch && !isExternallyShared(ch) && !dmPeerOf(ch) && ch.id ? [ch.id] : [];
            }),
          ),
        ];
        await forEachBounded(channelQueue, async (id) => {
          if (externalAllowed) {
            const info = await directory
              .getChannelInfo(client, id)
              .catch(swallowAs("slack: live search dm channel info", undefined));
            allowedChannels.set(
              id,
              !(
                info &&
                (isExternallyShared(info) || (teamId && info.context_team_id && info.context_team_id !== teamId))
              ),
            );
          } else {
            allowedChannels.set(
              id,
              await isAllInternalRoom(directory, client, id, { authz: "surface-context" }).catch(
                swallowAs("slack: live search match room gate", false),
              ),
            );
          }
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
          await forEachBounded(dmUserQueue, async (user) => {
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
              if (ch.is_im || isExternallyShared(ch) || ch.is_shared || ch.is_org_shared) return [];
              if (floor.kind === "public" && (ch.is_private || ch.is_mpim || ch.is_group)) return [];
              return [ch.id];
            }),
          ),
        ];
        await forEachBounded(channelQueue, async (id) => {
          const hitInfo = await directory
            .getChannelInfo(client, id)
            .catch(swallowAs("slack: live search match info", undefined));
          allowedChannels.set(
            id,
            await channelAllowedInFloor(client, id, hitInfo, floor, callerChannel, externalAllowed),
          );
        });
      }
      const shaped: RecentMessage[] = matches
        .filter((m) => {
          const ch = m?.channel as ChannelMeta | undefined;
          if (!ch || isExternallyShared(ch)) return false;
          if (teamId && ch.context_team_id && ch.context_team_id !== teamId) return false;
          if (floor.kind === "dm") {
            const peer = dmPeerOf(ch);
            if (peer) return externalAllowed || allowedDmUsers.get(peer) === true;
            return Boolean(ch.id && allowedChannels.get(ch.id) === true);
          }
          if (!ch.id || ch.is_im || ch.is_shared || ch.is_org_shared) return false;
          if (ch.id === callerChannel && !callerInfo.is_im) return true;
          return allowedChannels.get(ch.id) === true;
        })
        .map((m) => ({
          ts: String(m.ts ?? ""),
          name: String(m.username || m.user || "someone"),
          text: slackMessageContent(m).text,
          ...(m.user ? { authorId: String(m.user) } : {}),
        }))
        .filter((m) => m.ts);
      await post(buildContextWindow(shaped, { count }));
    } catch (err) {
      if (viewerToken && SLACK_AUTH_ERRORS.has(slackErrorCode(err) ?? "")) {
        await post({ messages: [], liveSearch: "unconnected" });
        return;
      }
      await post({ error: `Slack search failed: ${errText(err)}` });
    }
  }

  async function fetchContextHistory(
    client: any,
    channel: string,
    threadTs: string | undefined,
    before: string | undefined,
    live: boolean,
  ): Promise<{ raw: SlackHistoryMessage[]; hasMore: boolean; note?: string }> {
    if (deps.readHistory) return deps.readHistory(client, channel, threadTs, before, false, live);
    if (live) throw new Error("Live Slack history is unavailable.");
    const page = before ? { latest: before, inclusive: false } : {};
    if (threadTs) {
      const { messages, hasMore } = parseMessageList(
        await client.conversations.replies({
          channel,
          ts: threadTs,
          limit: managed ? SHARED_SLACK_HISTORY_LIMIT : (deps.historyLimit ?? RECENT_THREAD_LIMIT),
          ...page,
        }),
      );
      return { raw: messages, hasMore };
    }
    const { messages, hasMore } = parseMessageList(
      await client.conversations.history({
        channel,
        limit: managed ? SHARED_SLACK_HISTORY_LIMIT : (deps.historyLimit ?? RECENT_HISTORY_LIMIT),
        ...page,
      }),
    );
    return { raw: messages.slice().reverse(), hasMore };
  }

  async function findMessageAt(
    client: any,
    channel: string,
    ts: string,
    threadTs: string | undefined,
  ): Promise<SlackHistoryMessage | undefined> {
    client = deps.historyClient ?? client;
    if (threadTs) {
      const res = await client.conversations.replies({ channel, ts: threadTs, oldest: ts, inclusive: true, limit: 2 });
      const hit = parseMessageList(res).messages.find((m) => m?.ts === ts);
      if (hit) return hit;
    }
    const res = await client.conversations.history({ channel, latest: ts, inclusive: true, limit: 1 });
    return parseMessageList(res).messages.find((m) => m?.ts === ts);
  }

  async function fetchSurfaceFile(
    client: any,
    channel: string,
    conversationThreadTs: string | undefined,
    ref: { ts: string; threadTs?: string; name?: string },
  ): Promise<Record<string, unknown>> {
    const threadTs = typeof ref.threadTs === "string" && ref.threadTs ? ref.threadTs : conversationThreadTs;
    const msg = await findMessageAt(client, channel, ref.ts, threadTs);
    if (!msg) {
      return {
        error: "I couldn't find that message — if it's a thread reply, pass its threadTs (the parent message's ts) too",
      };
    }
    const files = (msg.files ?? []).filter((f) => f?.id);
    if (!files.length) return { error: "that message has no files attached" };
    let file: SlackFile | undefined;
    if (ref.name) {
      const want = ref.name.toLowerCase();
      file =
        files.find((f) => slackFileName(f).toLowerCase() === want) ??
        files.find((f) => slackFileName(f).toLowerCase().includes(want));
      if (!file)
        return {
          error: `that message has no file matching "${ref.name}" — it carries: ${files.map(slackFileName).join(", ")}`,
        };
    } else if (files.length === 1) {
      file = files[0]!;
    } else {
      return {
        error: `that message carries ${files.length} files — pass a name: ${files.map(slackFileName).join(", ")}`,
      };
    }
    const {
      attachments: [staged],
      issues,
    } = await stageFiles(client, channel, [file]);
    if (!staged) return { error: issues.join("; ") };
    return { attachments: [staged] };
  }

  function stageFiles(client: any, channel: string, files: SlackFile[]) {
    return stageSlackFiles(client, files, {
      token: botToken,
      where: { chat: channel },
      ...(trustedFileHost ? { trustedHost: trustedFileHost } : {}),
      core,
      directory,
    });
  }

  async function openGroupDm(client: any, participants: readonly string[]): Promise<Record<string, unknown>> {
    const people = [...new Set(participants.filter(Boolean))];
    if (people.length < 2) return { error: "a group DM needs at least two people besides me" };
    let groupId: string;
    try {
      groupId = await openConversationFor(client, people);
    } catch (err) {
      const code = slackErrorCode(err);
      if (code === "method_not_supported_for_channel_type" || code === "missing_scope")
        return { error: "I'm not allowed to open group DMs in this workspace (the app needs the mpim:write scope)" };
      return { error: `I couldn't open that group DM: ${errText(err)}` };
    }
    try {
      void directory.forceDirectorySync(client).catch(swallowAs("slack: sync after opening a group DM", undefined));
    } catch (err) {
      swallow("slack: sync after opening a group DM", err);
    }
    return { group: { groupId } };
  }

  async function fulfillSurfaceContext(client: any, r: SurfaceContextRequest): Promise<void> {
    const post = async (body: unknown): Promise<void> => {
      const { error, ...rest } = (body ?? {}) as { error?: string; messages?: unknown[] } & Record<string, unknown>;
      await core.fulfillContextRequest(
        r.id,
        typeof error === "string" ? { error } : { result: { ...rest, messages: rest.messages ?? [] } },
      );
    };
    try {
      const q = r.query ?? {};
      if (q.syncDirectory) {
        if (!deps.externalAccess)
          await directory.forceDirectorySync(client).catch(swallowAs("slack: on-demand directory sync", undefined));
        return await post({ messages: [] });
      }
      if (deps.externalAccess)
        return post({ error: "surface context reads aren't available on external Slack accounts" });
      if (q.openGroup) return await post(await openGroupDm(client, q.openGroup.participants ?? []));
      if (typeof q.searchAll === "string" && q.searchAll) {
        if (typeof q.conversationTarget !== "string" || !q.conversationTarget)
          return post({ error: "live search requires a conversation target" });
        const { channel } = parseDeliveryTarget(q.conversationTarget);
        const info = await directory.getChannelInfo(client, channel);
        if (!info) return post({ error: "I can't see that channel" });
        if (isExternallyShared(info)) return post({ error: "that channel is externally shared, so I won't read it" });
        if (!isSameWorkspaceChannel(info, ownTeamId()))
          return post({ error: "that channel is shared outside this workspace, so I won't read it" });
        if (!(await isAllInternalRoom(directory, client, channel, { info, authz: "surface-context" })))
          return post({ error: "that channel has external participants or guests, so I won't read it" });
        return fulfillLiveSearch(
          client,
          channel,
          info,
          q,
          Math.max(1, Math.min(RECENT_THREAD_LIMIT, Number(q.count) || 100)),
          post,
        );
      }
      let channel: string;
      let threadTs: string | undefined;
      let info: ChannelMeta | undefined;
      if (typeof q.conversationTarget === "string" && q.conversationTarget) {
        ({ channel, threadTs } = parseDeliveryTarget(q.conversationTarget));
      } else if (typeof q.channelId === "string" && q.channelId) {
        channel = q.channelId;
        info = await directory.getChannelInfo(client, channel);
        if (!info) return post({ error: "I can't see that channel" });
        if (isExternallyShared(info)) return post({ error: "that channel is externally shared, so I won't read it" });
        if (info.is_member === false)
          return post({ error: "I'm not a member of that channel — ask someone to /invite me there" });
        if (q.searchRoom && q.searchRoom.kind !== "dm") {
          const floor = await resolveChannelReadFloor(client, q.searchRoom);
          if (!(await channelAllowedInFloor(client, channel, info, floor, q.searchRoom.callerChannelId, true)))
            return post({ error: "that channel isn't readable by everyone in this conversation" });
        }
      } else {
        return post({ error: "malformed context request" });
      }
      if (
        !(await deps.externalParticipantsEnabled()) &&
        !(await isAllInternalRoom(directory, client, channel, {
          ...(info ? { info } : {}),
          authz: "surface-context",
        }))
      ) {
        return post({ error: "that channel has external participants or guests, so I won't read it" });
      }
      if (q.file && typeof q.file.ts === "string" && q.file.ts) {
        return await post(await fetchSurfaceFile(client, channel, threadTs, q.file));
      }
      if (q.fileIds?.length)
        return await post(
          await stageFiles(
            client,
            channel,
            q.fileIds.map((id) => ({ id })),
          ),
        );
      const count = Math.max(
        1,
        Math.min(
          RECENT_THREAD_LIMIT,
          Number(q.count) || (managed ? SHARED_SLACK_HISTORY_LIMIT : (deps.historyLimit ?? 100)),
        ),
      );
      const before = typeof q.before === "string" && q.before ? q.before : undefined;
      const outcomes = await Promise.allSettled([
        fetchContextHistory(client, channel, undefined, before, q.live === true),
        threadTs
          ? fetchContextHistory(client, channel, threadTs, before, q.live === true)
          : Promise.resolve<{ raw: SlackHistoryMessage[]; hasMore: boolean }>({ raw: [], hasMore: false }),
      ]);
      const byTs = new Map<string, SlackHistoryMessage>();
      const notes = new Set<string>();
      let hasMore = false;
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
          hasMore = true;
          notes.add(
            slackHistoryRateLimitMessage(outcome.reason, deps.historyRateLimitOptions) ??
              "Some Slack context could not be read; earlier messages may be missing.",
          );
          continue;
        }
        for (const message of outcome.value.raw) if (message.ts) byTs.set(message.ts, message);
        hasMore ||= outcome.value.hasMore;
        if ("note" in outcome.value && outcome.value.note) notes.add(outcome.value.note);
      }
      const raw = [...byTs.values()];
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (q.live === true && failure?.status === "rejected") throw failure.reason;
      if (q.live === true && threadTs && outcomes[0]?.status === "fulfilled" && outcomes[0].value.hasMore)
        throw new Error("Live Slack thread context includes truncated channel history; read the channel separately.");
      if (!raw.length && failure?.status === "rejected") throw failure.reason;
      const note = [...notes].join(" ");
      const people: SlackPeople = { names: new Map(), principals: new Map() };
      const shaped = await serializer.shapeRecentMessages(client, raw, "", people);
      if (q.live === true && hasMore && !shaped.length)
        throw new Error("Live Slack history contains only filtered messages; an earlier page could not be located.");
      if (q.live === true) for (const message of shaped) message.reactions ??= [];
      await post({
        ...buildContextWindow(shaped, {
          count,
          ...(typeof q.match === "string" && q.match ? { match: q.match } : {}),
          scanHasMore: hasMore,
          nameById: people.names,
        }),
        ...(note ? { note } : {}),
      });
    } catch (err) {
      const code = slackErrorCode(err);
      let msg = slackHistoryRateLimitMessage(err, deps.historyRateLimitOptions) ?? `Slack read failed: ${errText(err)}`;
      if (code === "not_in_channel") msg = "I'm not a member of that channel — ask someone to /invite me there";
      else if (code === "channel_not_found") msg = "I can't see that channel";
      await post({ error: msg });
    }
  }

  return {
    fulfillSurfaceContext: (client, request) =>
      deps.rateLimitNotice
        ? deps.rateLimitNotice.run(client, request.query.rateLimitRecipient, () =>
            fulfillSurfaceContext(client, request),
          )
        : fulfillSurfaceContext(client, request),
  };
}
