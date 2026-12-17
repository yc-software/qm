import {
  channelPrivacyChange,
  createDeduper,
  dedupeKey,
  isGroupMembershipMessage,
  isThreadReply,
  mentionsBot,
  onBotJoinedChannel,
  type SurfaceHeaderClient,
  shouldProcessMessage,
} from "./lib.ts";
import {
  isDirectChannelType,
  parseEventId,
  parseLifecycleEvent,
  parseMessageEvent,
  parseReactionEvent,
  slackBotName,
} from "./payloads.ts";
import type { AckGate } from "./deferred-ack.ts";
import { slackMessageContent } from "./message-content.ts";
import { isAllInternalRoom, type BotIdentity, type Directory } from "./directory.ts";
import type { ActorAssertion } from "./identity.ts";
import type { DenyResponder } from "./allow-from.ts";
import { swallowAs } from "../util/errors.ts";
import type { Mirror } from "./mirror.ts";
import type { TurnHandler } from "./turn-handler.ts";
import { shouldMirrorMessage, isOwnSlackMessage, isOwnStatusEvent, isBotAuthored } from "./message-gating.ts";
import { mentionsAny, writtenByAny } from "./message-gating.ts";
import { createUnfurlWaiter } from "./unfurl-wait.ts";

interface EventArgs {
  event: unknown;
  body: unknown;
  client: any;
  context: { ackGate?: AckGate };
}

interface MessageArgs {
  message: unknown;
  body: unknown;
  client: any;
  context: { ackGate?: AckGate };
}

export function registerSlackEvents(
  app: {
    event(name: string, handler: (args: any) => Promise<void>): void;
    message(handler: (args: any) => Promise<void>): void;
  },
  deps: {
    handler: TurnHandler;
    mirror: Mirror;
    directory: Directory;
    ids: BotIdentity;
    deduper: ReturnType<typeof createDeduper>;
    externalParticipantsEnabled(): Promise<boolean>;
    allowActor?: (actor: ActorAssertion) => boolean;
    personaId?: string;
    siblings?(): BotIdentity[];
    denyResponder?: DenyResponder;
    chatWebUrl?: string;
    backfillHistory?: (client: unknown, channel: string) => Promise<unknown>;
    ensureHeader?: (
      client: SurfaceHeaderClient,
      channel: string,
      scopeId: string,
      kind: "dm" | "channel",
      ensureOpts?: { pinNew?: boolean },
    ) => void;
    inboxMessage?: (
      client: unknown,
      msg: {
        channel: string;
        ts: string;
        threadTs?: string;
        text?: string;
        senderSlackId?: string;
        isDirectMessage: boolean;
      },
    ) => void;
  },
): void {
  const { handler, mirror, directory, ids, deduper, allowActor, denyResponder } = deps;
  const unfurls = createUnfurlWaiter();
  const actorAllowed = async (client: any, userId: string | undefined): Promise<boolean> => {
    if (!allowActor) return true;
    if (!userId) return false;
    if (userId === ids.botUserId) return true;
    const { actor, ok } = await directory.classifyUserCached(client, userId);
    if (ok === false) throw new Error("Slack event actor lookup unavailable");
    return allowActor(actor);
  };
  const denyDirectApproach = async (
    client: any,
    opts: { channel: string; userId?: string; kind: "dm" | "channel"; threadTs?: string; isBot?: boolean },
  ): Promise<void> => {
    if (!denyResponder || !opts.userId || opts.isBot) return;
    if (!denyResponder.shouldSend(`${opts.channel}:${opts.userId}`)) return;
    if (opts.kind === "channel") {
      await client.chat
        .postEphemeral({ channel: opts.channel, user: opts.userId, text: denyResponder.message })
        .catch(swallowAs("slack: deny ephemeral", undefined));
    } else {
      await client.chat
        .postMessage({
          channel: opts.channel,
          text: denyResponder.message,
          ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
        })
        .catch(swallowAs("slack: deny reply", undefined));
    }
  };
  const { dispatch, handleReactionEvent, threadFollower } = handler;
  const { mirrorMessageEvent, mirrorDeletionEvent, present } = mirror;
  const { syncForUnseenGroup, forceDirectorySync } = directory;
  const eventIdentity = async (
    client: any,
    event: { user?: string; bot_id?: string },
  ): Promise<{ userId: string; actor?: { externalId: string; isBot: true; displayName?: string } }> => {
    if (event.user) return { userId: event.user };
    if (!event.bot_id) return { userId: "" };
    try {
      const bot = (await client.bots.info({ bot: event.bot_id })).bot;
      if (bot?.user_id) return { userId: String(bot.user_id) };
      if (bot?.id === event.bot_id && bot.deleted !== true) {
        return {
          userId: event.bot_id,
          actor: {
            externalId: event.bot_id,
            isBot: true,
            ...(bot.name ? { displayName: String(bot.name) } : {}),
          },
        };
      }
    } catch {
      return { userId: event.bot_id };
    }
    return { userId: event.bot_id };
  };

  app.event("app_mention", async ({ event, body, client, context }: EventArgs) => {
    try {
      const receivedAt = performance.now();
      const e = parseMessageEvent(event);
      if (!shouldProcessMessage(e, ids.botUserId, ids.ownBotId)) return;
      const identity = await eventIdentity(client, e);
      if (allowActor && !(await actorAllowed(client, identity.userId))) {
        if (deduper.seen(dedupeKey({ event_id: parseEventId(body), channel: e.channel, ts: e.ts }))) return;
        await denyDirectApproach(client, {
          channel: e.channel,
          userId: identity.userId,
          kind: "channel",
          isBot: isBotAuthored(e) || Boolean(identity.actor?.isBot),
        });
        return;
      }
      const key = dedupeKey({
        event_id: parseEventId(body),
        client_msg_id: e.client_msg_id,
        channel: e.channel,
        ts: e.ts,
      });
      const content = slackMessageContent(e);
      const unfurled = async () => slackMessageContent(await unfurls.withUnfurls(client, e, receivedAt));
      await dispatch(
        key,
        {
          kind: "channel",
          channel: e.channel,
          userId: identity.userId,
          ...(identity.actor ? { actor: identity.actor } : {}),
          rawText: content.text,
          subtype: e.subtype ?? "",
          ...(e.bot_id ? { botId: e.bot_id } : {}),
          ...(slackBotName(e) ? { authorName: slackBotName(e) } : {}),
          files: content.files,
          content: unfurled,
          threadTs: e.thread_ts,
          ts: e.ts,
          ...(isBotAuthored(e) ? { botAuthored: true } : {}),
          message: e,
          ackGate: context.ackGate,
        },
        client,
      );
    } catch (error) {
      context.ackGate?.failed("Slack mention processing failed");
      throw error;
    }
  });

  app.message(async ({ message, body, client, context }: MessageArgs) => {
    try {
      const receivedAt = performance.now();
      const m = parseMessageEvent(message);
      if (m.subtype === "message_changed" && m.message) unfurls.delivered(m.channel, m.message);
      if (isOwnStatusEvent(m, ids.botUserId, ids.ownBotId)) return;
      if (
        m.channel &&
        !m.channel_type &&
        (shouldMirrorMessage(m) || m.subtype === "message_changed" || m.subtype === "message_deleted")
      ) {
        const info = await directory.getChannelInfo(client, m.channel);
        if (!info) throw new Error("Slack message channel lookup unavailable");
        if (info.is_im) m.channel_type = "im";
        else if (info.is_mpim) m.channel_type = "mpim";
        else m.channel_type = info.is_private ? "group" : "channel";
      }
      const eventId = parseEventId(body);
      const privacyChange = channelPrivacyChange(m);
      if (privacyChange) {
        await forceDirectorySync(client, privacyChange.channel);
      }
      if (isGroupMembershipMessage(m)) {
        await forceDirectorySync(client);
      }
      const ackGate = context.ackGate;
      if (m.channel && m.ts && !m.hidden && !m.subtype && !isBotAuthored(m)) {
        const text = slackMessageContent(m).text;
        deps.inboxMessage?.(client, {
          channel: m.channel,
          ts: m.ts,
          isDirectMessage: isDirectChannelType(m.channel_type),
          ...(m.thread_ts ? { threadTs: m.thread_ts } : {}),
          ...(text ? { text } : {}),
          ...(m.user ? { senderSlackId: m.user } : {}),
        });
      }
      if (m.subtype === "message_changed" && m.message?.subtype === "tombstone" && m.message.ts && m.channel) {
        const type = m.channel_type;
        if (type === "channel" || type === "group" || type === "mpim" || type === "im")
          await mirrorDeletionEvent(client, { container: m.channel, ts: m.message.ts });
        return;
      }
      if (
        !(await actorAllowed(
          client,
          isOwnSlackMessage(m.message ?? m.previous_message ?? m, ids.botUserId, ids.ownBotId)
            ? ids.botUserId
            : (m.user ?? m.message?.user ?? m.previous_message?.user),
        ))
      ) {
        if (m.channel_type === "im" && shouldProcessMessage(m, ids.botUserId, ids.ownBotId)) {
          await denyDirectApproach(client, {
            channel: m.channel,
            userId: m.user,
            kind: "dm",
            threadTs: m.thread_ts,
            isBot: isBotAuthored(m),
          });
        }
        return;
      }
      if (m.subtype === "message_changed" && m.message) {
        const textChanged = m.previous_message?.text === undefined || m.previous_message.text !== m.message.text;
        const editedAt = Number(m.message.edited?.ts) || (textChanged ? Number(m.ts) : 0);
        if (shouldMirrorMessage(m.message))
          await mirrorMessageEvent({ ...m.message, channel: m.channel, channel_type: m.channel_type }, client, {
            partial: true,
            ...(!shouldProcessMessage(m.message, "", "") ? { handled: true } : {}),
            ...(editedAt > 0 ? { editedAt: Math.round(editedAt * 1000) } : {}),
            ...(m.channel_type === "im" ? { kind: "dm" as const } : {}),
          });
        return;
      }
      if (m.subtype === "message_deleted" && m.deleted_ts) {
        const type = m.channel_type;
        const prev = m.previous_message;
        const selfDelete = Boolean(prev && isOwnSlackMessage(prev, ids.botUserId, ids.ownBotId));
        if (m.channel && (type === "channel" || type === "group" || type === "mpim" || type === "im"))
          await mirrorDeletionEvent(client, {
            container: m.channel,
            ts: m.deleted_ts,
            ...(prev?.thread_ts && prev.thread_ts !== m.deleted_ts ? { sub: prev.thread_ts } : {}),
            ...(selfDelete ? { self: true } : {}),
          });
        return;
      }
      if (!shouldMirrorMessage(m)) return;
      if (!shouldProcessMessage(m, ids.botUserId, ids.ownBotId)) {
        await mirrorMessageEvent(m, client, {
          handled: true,
          ...(m.channel_type === "im" ? { kind: "dm" } : {}),
        });
        return;
      }

      if (m.channel_type === "im") {
        const identity = await eventIdentity(client, m);
        const key = dedupeKey({
          event_id: eventId,
          client_msg_id: m.client_msg_id,
          channel: m.channel,
          ts: m.ts,
        });
        const content = slackMessageContent(m);
        const unfurled = async () => slackMessageContent(await unfurls.withUnfurls(client, m, receivedAt));
        await dispatch(
          key,
          {
            kind: "dm",
            channel: m.channel,
            userId: identity.userId,
            ...(identity.actor ? { actor: identity.actor } : {}),
            ...(m.bot_id ? { botId: m.bot_id } : {}),
            ...(slackBotName(m) ? { authorName: slackBotName(m) } : {}),
            rawText: content.text,
            subtype: m.subtype ?? "",
            files: content.files,
            content: unfurled,
            threadTs: m.thread_ts,
            ts: m.ts,
            ...(isBotAuthored(m) ? { botAuthored: true } : {}),
            message: m,
            ackGate,
          },
          client,
        );
        return;
      }

      if (m.channel_type === "channel" || m.channel_type === "group" || m.channel_type === "mpim") {
        if (m.channel_type === "mpim" && m.channel) syncForUnseenGroup(client, m.channel);
        const threadReply = isThreadReply(m);
        const isMention = mentionsBot(m.text ?? "", ids.botUserId);
        const others = deps.siblings?.() ?? [];
        const notOurs = isMention || mentionsAny(others, m.text ?? "") || writtenByAny(others, m);
        const threadTs = m.thread_ts;
        const follower =
          threadReply && !notOurs && threadTs ? await threadFollower(client, m.channel, threadTs, m.ts) : undefined;
        await mirrorMessageEvent(m, client, follower ? { ambientClaimed: true } : {});
        if (!threadReply || notOurs || follower === "sibling") return;
        if (!follower) {
          console.error(
            `[slack-plugin] thread-follow skipped: no bot stake detected in thread ch=${m.channel} thread_ts=${m.thread_ts} ts=${m.ts}`,
          );
          return;
        }
        const key = dedupeKey({
          event_id: eventId,
          client_msg_id: m.client_msg_id,
          channel: m.channel,
          ts: m.ts,
        });
        const identity = await eventIdentity(client, m);
        const content = slackMessageContent(m);
        const unfurled = async () => slackMessageContent(await unfurls.withUnfurls(client, m, receivedAt));
        await dispatch(
          key,
          {
            kind: "channel",
            channel: m.channel,
            userId: identity.userId,
            ...(identity.actor ? { actor: identity.actor } : {}),
            ...(m.bot_id ? { botId: m.bot_id } : {}),
            ...(slackBotName(m) ? { authorName: slackBotName(m) } : {}),
            rawText: content.text,
            subtype: m.subtype ?? "",
            files: content.files,
            content: unfurled,
            threadTs: m.thread_ts,
            ts: m.ts,
            unprompted: true,
            ...(isBotAuthored(m) ? { botAuthored: true } : {}),
            message: m,
            ackGate,
          },
          client,
        );
      }
    } catch (error) {
      context.ackGate?.failed("Slack message processing failed");
      throw error;
    }
  });

  app.event("member_joined_channel", async ({ event, body, client }: EventArgs) => {
    const e = parseLifecycleEvent(event);
    if (deduper.seen(dedupeKey({ event_id: parseEventId(body), channel: e.channel, ts: e.eventTs }))) return;
    if (e.user === ids.botUserId) {
      if (e.channel) await present(client, e.channel).catch(swallowAs("slack: hold room on app join", undefined));
      if (e.channel && deps.backfillHistory) {
        const channel = e.channel;
        await (async () => {
          const allowed =
            (await deps.externalParticipantsEnabled()) ||
            (await isAllInternalRoom(directory, client, channel, { authz: "history-backfill" }));
          if (allowed) await deps.backfillHistory!(client, channel);
        })().catch(swallowAs("slack: backfill history on bot join", undefined));
      }
      if (allowActor || deps.personaId) {
        await forceDirectorySync(client);
        return;
      }
      await onBotJoinedChannel({
        client,
        channel: e.channel,
        joinerUserId: e.user,
        botUserId: ids.botUserId,
        chatWebUrl: deps.chatWebUrl,
        syncDirectory: () => forceDirectorySync(client),
        ...(deps.ensureHeader
          ? {
              ensureHeader: (channel: string) =>
                deps.ensureHeader!(client as SurfaceHeaderClient, channel, `channel:${channel}`, "channel", {
                  pinNew: true,
                }),
            }
          : {}),
      });
    } else {
      await forceDirectorySync(client, e.channel);
    }
  });

  for (const evt of ["channel_created", "channel_rename", "channel_unarchive"] as const) {
    app.event(evt, async ({ event, body, client }: EventArgs) => {
      const e = parseLifecycleEvent(event);
      if (deduper.seen(dedupeKey({ event_id: parseEventId(body), channel: e.channel, ts: e.eventTs }))) return;
      await forceDirectorySync(client, e.channel);
    });
  }

  app.event("member_left_channel", async ({ event, body, client }: EventArgs) => {
    const e = parseLifecycleEvent(event);
    if (deduper.seen(dedupeKey({ event_id: parseEventId(body), channel: e.channel, ts: e.eventTs }))) return;
    if (e.channel && e.user) await present(client, e.channel, e.user);
    const principalId = e.user ? (await directory.classifyUserCached(client, e.user)).actor.externalId : undefined;
    await forceDirectorySync(client, e.channel, principalId);
  });

  app.event("assistant_thread_started", async () => {});
  app.event("assistant_thread_context_changed", async () => {});

  app.event("reaction_added", async ({ event, body, client }: EventArgs) => {
    const reaction = parseReactionEvent(event);
    if (reaction.user === ids.botUserId) return;
    await handleReactionEvent(reaction, parseEventId(body), client, true);
  });
  app.event("reaction_removed", async ({ event, body, client }: EventArgs) => {
    const reaction = parseReactionEvent(event);
    if (reaction.user === ids.botUserId) return;
    await handleReactionEvent(reaction, parseEventId(body), client, false);
  });
}
