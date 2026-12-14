import { createKeyedQueue } from "../../util/async.ts";
import { discordRestOptions } from "./rest.ts";
import { isDiscordId } from "./settings.ts";
import { errMessage } from "../../util/errors.ts";
import {
  ChannelType,
  Client,
  DiscordAPIError,
  Events,
  GatewayDispatchEvents,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  RESTJSONErrorCodes,
  type Attachment,
  type ButtonInteraction,
  type ClientOptions,
  type Message,
  type MessageReaction,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from "discord.js";
import type {
  DiscordChannelSnapshot,
  DiscordGenericEvent,
  DiscordNormalizationDeps,
  DiscordUserSnapshot,
} from "./events.ts";
import {
  discordEventId,
  discordReactionName,
  discordShouldHandleGuild,
  normalizeDiscordActionEvent,
  normalizeDiscordDeletionEvent,
  normalizeDiscordMessageEvent,
  normalizeDiscordReactionEvent,
} from "./events.ts";
import type { GenericChatFile, GenericChatUser } from "../generic-chat/protocol.ts";

export interface DiscordGatewayDeps {
  client: Client<true>;
  account: string;
  boundGuildId: string;
  bot: GenericChatUser;
  mappings(): Promise<readonly { discordUserId: string; email: string }[] | undefined>;
  accept(event: DiscordGenericEvent, observedAt: number): Promise<void>;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface DiscordGateway {
  start(): void;
  stop(): void;
}

type FullMessage = Message<boolean>;

export function discordGatewayClient(options: Partial<ClientOptions> = {}) {
  return new Client({
    ...options,
    rest: discordRestOptions(options.rest),
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.DirectMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });
}

function report(deps: Pick<DiscordGatewayDeps, "onError">, error: unknown) {
  if (deps.onError) deps.onError(error);
  else console.error(errMessage(error));
}

async function refetch<T>(deps: Pick<DiscordGatewayDeps, "onError">, fetch: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fetch();
  } catch (error) {
    report(deps, error);
    return undefined;
  }
}

async function currentGuildMember(client: Client<true>, guildId: string, userId: string) {
  const guild = await client.guilds.fetch(guildId);
  try {
    await guild.members.fetch({ user: userId, force: true });
    return true;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) return false;
    throw error;
  }
}

function normalization(
  deps: DiscordGatewayDeps,
  mappings: readonly { discordUserId: string; email: string }[],
): DiscordNormalizationDeps {
  return {
    account: deps.account,
    boundGuildId: deps.boundGuildId,
    bot: deps.bot,
    async resolveIdentity({ userId, dm }) {
      const email = mappings.find((m) => m.discordUserId === userId)?.email;
      if (!dm) return { email, linked: Boolean(email), currentMember: true };
      if (!email) return undefined;
      return { email, linked: true, currentMember: await currentGuildMember(deps.client, deps.boundGuildId, userId) };
    },
  };
}

function userSnapshot(user: User): DiscordUserSnapshot {
  return { id: user.id, name: user.globalName ?? user.username, ...(user.bot ? { bot: true } : {}) };
}

function files(attachments: Map<string, Attachment>): GenericChatFile[] {
  const mapped = [...attachments.values()].map((attachment) => ({
    id: attachment.id,
    name: attachment.name || attachment.id,
    content_type: attachment.contentType || "application/octet-stream",
    size_bytes: attachment.size,
    url: attachment.url,
  }));
  return mapped;
}

function channelName(message: FullMessage) {
  const channel = message.channel;
  if (channel.isDMBased()) return undefined;
  if (channel.isThread()) return channel.parent?.name ?? channel.name;
  return "name" in channel ? channel.name : undefined;
}

function channelSnapshot(message: FullMessage, deps: Pick<DiscordGatewayDeps, "boundGuildId">) {
  const channel = message.channel;
  if (channel.isDMBased()) return { id: channel.id, dm: true };
  if (!discordShouldHandleGuild(message.guildId, deps.boundGuildId)) return undefined;
  if (channel.isThread()) {
    if (!channel.parentId) return undefined;
    return {
      id: channel.parentId,
      guildId: message.guildId ?? undefined,
      name: channelName(message),
      threadId: channel.id,
    };
  }
  return { id: channel.id, guildId: message.guildId ?? undefined, name: channelName(message) };
}

function messageSnapshot(message: FullMessage, deps: Pick<DiscordGatewayDeps, "boundGuildId" | "bot">) {
  const channel = channelSnapshot(message, deps);
  if (!channel) return undefined;
  return {
    id: message.id,
    channel,
    author: userSnapshot(message.author),
    body: message.content ?? "",
    createdAt: message.createdAt,
    mentionsBot: message.mentions.users.has(deps.bot.id),
    appPost: message.author.id === deps.bot.id,
    files: files(message.attachments),
  };
}

const CANT_APPROVE = "I can't approve this from here.";
const CLICK_FAILED = "I couldn't record that click. Try again in a moment.";

interface DiscordDeletionPacket {
  channelId: string;
  guildId?: string;
  ids: string[];
}

export function discordDeletionPacket(packet: unknown): DiscordDeletionPacket | undefined {
  if (!packet || typeof packet !== "object") return undefined;
  const { t, d } = packet as { t?: unknown; d?: unknown };
  if (t !== GatewayDispatchEvents.MessageDelete && t !== GatewayDispatchEvents.MessageDeleteBulk) return undefined;
  if (!d || typeof d !== "object") return undefined;
  const data = d as { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown };
  if (typeof data.channel_id !== "string" || !isDiscordId(data.channel_id)) return undefined;
  if (data.guild_id !== undefined && data.guild_id !== null && typeof data.guild_id !== "string") return undefined;
  const bulk: unknown[] = Array.isArray(data.ids) ? data.ids : [];
  const raw = t === GatewayDispatchEvents.MessageDelete ? [data.id] : bulk;
  const ids = [...new Set(raw.filter((id): id is string => typeof id === "string" && isDiscordId(id)))];
  if (!ids.length) return undefined;
  return { channelId: data.channel_id, ...(typeof data.guild_id === "string" ? { guildId: data.guild_id } : {}), ids };
}

interface DeletedChannel {
  id: string;
  type?: ChannelType;
  guildId?: string | null;
  parentId?: string | null;
  recipientId?: string | null;
  isDMBased(): boolean;
  isThread(): boolean;
}

async function deletedPlace(
  deps: DiscordGatewayDeps,
  packet: DiscordDeletionPacket,
): Promise<{ channel: DiscordChannelSnapshot; recipient?: { id: string } } | undefined> {
  const { client, boundGuildId } = deps;
  if (packet.guildId !== undefined && packet.guildId !== boundGuildId) return undefined;
  let channel: DeletedChannel | undefined;
  try {
    channel = ((await client.channels.fetch(packet.channelId)) ?? undefined) as DeletedChannel | undefined;
  } catch (error) {
    report(deps, error);
    return undefined;
  }
  if (!channel || channel.id !== packet.channelId) return undefined;
  if (channel.isDMBased()) {
    if (packet.guildId !== undefined || channel.type !== ChannelType.DM || !channel.recipientId) return undefined;
    return { channel: { id: channel.id, dm: true }, recipient: { id: channel.recipientId } };
  }
  if (packet.guildId === undefined || channel.guildId !== boundGuildId) return undefined;
  if (!channel.isThread()) return { channel: { id: channel.id, guildId: boundGuildId } };
  if (!channel.parentId) return undefined;
  return { channel: { id: channel.parentId, guildId: boundGuildId, threadId: channel.id } };
}

async function normalized<T>(
  deps: DiscordGatewayDeps,
  normalize: (norm: DiscordNormalizationDeps) => Promise<T | undefined>,
): Promise<T | undefined> {
  const mappings = await deps.mappings();
  return mappings && normalize(normalization(deps, mappings));
}

async function acceptNormalized(
  deps: DiscordGatewayDeps,
  normalize: (norm: DiscordNormalizationDeps) => Promise<DiscordGenericEvent | undefined>,
): Promise<void> {
  const event = await normalized(deps, normalize);
  if (event) await deps.accept(event, deps.now?.() ?? Date.now());
}

export function createDiscordGateway(deps: DiscordGatewayDeps): DiscordGateway {
  const orderedMessages = createKeyedQueue();
  const enqueueMessage = (id: string, accept: () => Promise<void>) => {
    void orderedMessages(id, accept).catch((error) => report(deps, error));
  };

  const messageCreate = (message: FullMessage) => {
    const snap = messageSnapshot(message, deps);
    if (!snap) return;
    enqueueMessage(message.id, () =>
      acceptNormalized(deps, (norm) =>
        normalizeDiscordMessageEvent(
          { type: "message.created", eventId: discordEventId("message", "created", message.id), message: snap },
          norm,
        ),
      ),
    );
  };

  const messageUpdate = (_oldMessage: FullMessage | PartialMessage, newMessage: FullMessage | PartialMessage) => {
    enqueueMessage(newMessage.id, () =>
      acceptNormalized(deps, async (norm) => {
        const fetched = newMessage.partial ? await refetch(deps, () => newMessage.fetch()) : newMessage;
        if (!fetched) return undefined;
        const snap = messageSnapshot(fetched, deps);
        if (!snap) return undefined;
        return normalizeDiscordMessageEvent(
          {
            type: "message.updated",
            eventId: discordEventId("message", "updated", fetched.id, String(fetched.editedTimestamp ?? Date.now())),
            message: snap,
          },
          norm,
        );
      }),
    );
  };

  const raw = (packet: unknown) => {
    const deletion = discordDeletionPacket(packet);
    if (!deletion) return;
    let placement: ReturnType<typeof deletedPlace> | undefined;
    for (const id of deletion.ids) {
      enqueueMessage(id, async () => {
        placement ??= deletedPlace(deps, deletion);
        const place = await placement;
        if (!place) return;
        await acceptNormalized(deps, (norm) =>
          normalizeDiscordDeletionEvent(
            { eventId: discordEventId("message", "deleted", id), messageId: id, ...place },
            norm,
          ),
        );
      });
    }
  };

  const reaction = (type: "reaction.added" | "reaction.removed") => {
    return (rawReaction: MessageReaction | PartialMessageReaction, rawUser: User | PartialUser) => {
      void acceptNormalized(deps, async (norm) => {
        const [fullReaction, fullUser] = await Promise.all([
          rawReaction.partial ? refetch(deps, () => rawReaction.fetch()) : rawReaction,
          rawUser.partial ? refetch(deps, () => rawUser.fetch()) : rawUser,
        ]);
        if (!fullReaction || !fullUser) return undefined;
        const partial = fullReaction.message;
        const message = partial.partial ? await refetch(deps, () => partial.fetch()) : partial;
        if (!message) return undefined;
        const snap = messageSnapshot(message, deps);
        if (!snap) return undefined;
        const name = discordReactionName(fullReaction.emoji.name, fullReaction.emoji.id);
        return normalizeDiscordReactionEvent(
          {
            type,
            eventId: discordEventId(
              "reaction",
              type === "reaction.added" ? "added" : "removed",
              message.id,
              fullUser.id,
              name,
            ),
            message: snap,
            user: userSnapshot(fullUser),
            name,
          },
          norm,
        );
      }).catch((error) => report(deps, error));
    };
  };

  const privately = (button: ButtonInteraction, content: string) =>
    (button.deferred || button.replied
      ? button.followUp({ content, flags: MessageFlags.Ephemeral })
      : button.reply({ content, flags: MessageFlags.Ephemeral })
    ).catch((error: unknown) => report(deps, error));

  const interactionCreate = (interaction: unknown) => {
    void (async () => {
      if (!(typeof interaction === "object" && interaction && "isButton" in interaction)) return;
      const button = interaction as ButtonInteraction;
      if (!button.isButton()) return;
      const snap = messageSnapshot(button.message, deps);
      const event =
        snap &&
        (await normalized(deps, (norm) =>
          normalizeDiscordActionEvent(
            {
              eventId: discordEventId("interaction", button.id),
              message: snap,
              user: userSnapshot(button.user),
              actionId: button.customId,
            },
            norm,
          ),
        ));
      if (!event || event.action.user.member !== true) {
        await privately(button, CANT_APPROVE);
        return;
      }
      await button.deferUpdate().catch((error: unknown) => report(deps, error));
      try {
        await deps.accept(event, deps.now?.() ?? Date.now());
      } catch (error) {
        report(deps, error);
        await privately(button, CLICK_FAILED);
      }
    })().catch((error) => report(deps, error));
  };

  const reactionAdd = reaction("reaction.added");
  const reactionRemove = reaction("reaction.removed");

  return {
    start() {
      deps.client.on(Events.MessageCreate, messageCreate);
      deps.client.on(Events.MessageUpdate, messageUpdate);
      deps.client.on(Events.Raw, raw);
      deps.client.on(Events.MessageReactionAdd, reactionAdd);
      deps.client.on(Events.MessageReactionRemove, reactionRemove);
      deps.client.on(Events.InteractionCreate, interactionCreate);
    },
    stop() {
      deps.client.off(Events.MessageCreate, messageCreate);
      deps.client.off(Events.MessageUpdate, messageUpdate);
      deps.client.off(Events.Raw, raw);
      deps.client.off(Events.MessageReactionAdd, reactionAdd);
      deps.client.off(Events.MessageReactionRemove, reactionRemove);
      deps.client.off(Events.InteractionCreate, interactionCreate);
    },
  };
}
