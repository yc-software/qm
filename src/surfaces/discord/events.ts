import type {
  GenericChatActionEvent,
  GenericChatEvent,
  GenericChatFile,
  GenericChatReactionEvent,
  GenericChatUser,
} from "../generic-chat/protocol.ts";
import { isDiscordId } from "./settings.ts";

export type DiscordGenericEvent = GenericChatEvent | GenericChatReactionEvent | GenericChatActionEvent;

interface DiscordResolvedIdentity {
  user?: GenericChatUser;
  email?: string;
  name?: string;
  linked: boolean;
  currentMember: boolean;
}

export interface DiscordNormalizationDeps {
  account: string;
  boundGuildId: string;
  bot: GenericChatUser;
  resolveIdentity(input: {
    guildId: string;
    userId: string;
    dm: boolean;
  }): Promise<DiscordResolvedIdentity | undefined>;
}

export interface DiscordUserSnapshot {
  id: string;
  name?: string;
  bot?: boolean;
}

export interface DiscordChannelSnapshot {
  id: string;
  guildId?: string;
  name?: string;
  threadId?: string;
  dm?: boolean;
}

interface DiscordMessageSnapshot {
  id: string;
  channel: DiscordChannelSnapshot;
  author?: DiscordUserSnapshot;
  body: string;
  createdAt: Date;
  mentionsBot?: boolean;
  appPost?: boolean;
  files?: readonly GenericChatFile[];
}

export interface DiscordMessageInbound {
  type: "message.created" | "message.updated" | "message.deleted";
  eventId: string;
  message: DiscordMessageSnapshot;
}

export interface DiscordReactionInbound {
  type: "reaction.added" | "reaction.removed";
  eventId: string;
  message: DiscordMessageSnapshot;
  user: DiscordUserSnapshot;
  name: string;
}

export interface DiscordDeletionInbound {
  eventId: string;
  messageId: string;
  channel: DiscordChannelSnapshot;
  recipient?: DiscordUserSnapshot;
}

export interface DiscordActionInbound {
  eventId: string;
  message: DiscordMessageSnapshot;
  user: DiscordUserSnapshot;
  actionId: string;
}

function fallbackUser(user: DiscordUserSnapshot): GenericChatUser {
  return { id: user.id, ...(user.name ? { name: user.name } : {}), ...(user.bot ? { bot: true } : {}) };
}

async function normalizedUser(
  user: DiscordUserSnapshot,
  dm: boolean,
  deps: Pick<DiscordNormalizationDeps, "boundGuildId" | "bot" | "resolveIdentity">,
): Promise<GenericChatUser | undefined> {
  if (user.id === deps.bot.id) return { ...deps.bot, id: deps.bot.id, bot: true, member: true };
  const resolved = await deps.resolveIdentity({ guildId: deps.boundGuildId, userId: user.id, dm });
  if (dm && (resolved?.linked !== true || resolved.currentMember !== true)) return undefined;
  if (resolved?.linked === true)
    return {
      ...resolved.user,
      id: user.id,
      ...(resolved.email ? { email: resolved.email } : {}),
      name: resolved.user?.name ?? resolved.name ?? user.name,
      ...(resolved.currentMember ? { member: true } : {}),
    };
  if (dm) return undefined;
  return fallbackUser(user);
}

function messagePlace(
  message: Pick<DiscordMessageSnapshot, "channel">,
  deps: Pick<DiscordNormalizationDeps, "boundGuildId">,
) {
  const { channel } = message;
  if (channel.dm) return { kind: "dm" as const, chatId: channel.id };
  if (channel.guildId !== deps.boundGuildId) return undefined;
  return {
    kind: "group" as const,
    chatId: channel.id,
    ...(channel.threadId ? { threadId: channel.threadId } : {}),
    ...(channel.name ? { name: channel.name } : {}),
  };
}

function uniqueUsers(users: readonly GenericChatUser[]) {
  const seen = new Set<string>();
  const out: GenericChatUser[] = [];
  for (const user of users) {
    if (seen.has(user.id)) continue;
    seen.add(user.id);
    out.push(user);
  }
  return out;
}

function chatFor(message: DiscordMessageSnapshot, actor: GenericChatUser, deps: DiscordNormalizationDeps) {
  const place = messagePlace(message, deps);
  if (!place) return undefined;
  const bot = { ...deps.bot, id: deps.bot.id, bot: true, member: true };
  if (place.kind === "dm") return { id: place.chatId, kind: "dm" as const, members: uniqueUsers([actor, bot]) };
  return {
    id: place.chatId,
    kind: "group" as const,
    ...(place.name ? { name: place.name } : {}),
    members: uniqueUsers([actor, bot]),
  };
}

async function messageAuthor(message: DiscordMessageSnapshot, deps: DiscordNormalizationDeps) {
  if (!message.author) return undefined;
  const place = messagePlace(message, deps);
  if (!place) return undefined;
  return normalizedUser(message.author, place.kind === "dm", deps);
}

function messageBody(message: DiscordMessageSnapshot, author: GenericChatUser): GenericChatEvent["message"] {
  return {
    id: message.id,
    user: author,
    body: message.body,
    mentions_agent: message.mentionsBot === true,
    app_post: message.appPost === true,
    files: [...(message.files ?? [])],
    created_at: message.createdAt.toISOString(),
  };
}

export async function normalizeDiscordMessageEvent(
  input: DiscordMessageInbound,
  deps: DiscordNormalizationDeps,
): Promise<GenericChatEvent | undefined> {
  const author = await messageAuthor(input.message, deps);
  if (!author) return undefined;
  const chat = chatFor(input.message, author, deps);
  if (!chat) return undefined;
  const place = messagePlace(input.message, deps);
  if (!place) return undefined;
  return {
    protocol: 2,
    event_id: input.eventId,
    type: input.type,
    account: deps.account,
    chat,
    ...(place.kind === "group" && place.threadId ? { thread_id: place.threadId } : {}),
    message: messageBody(input.message, author),
  };
}

export async function normalizeDiscordReactionEvent(
  input: DiscordReactionInbound,
  deps: DiscordNormalizationDeps,
): Promise<GenericChatReactionEvent | undefined> {
  const place = messagePlace(input.message, deps);
  if (!place) return undefined;
  const reactor = await normalizedUser(input.user, place.kind === "dm", deps);
  const author = await messageAuthor(input.message, deps);
  if (!reactor || !author) return undefined;
  const chat = chatFor(input.message, reactor, deps);
  if (!chat) return undefined;
  return {
    protocol: 2,
    event_id: input.eventId,
    type: input.type,
    account: deps.account,
    chat,
    ...(place.kind === "group" && place.threadId ? { thread_id: place.threadId } : {}),
    message: messageBody(input.message, author),
    reaction: { name: input.name, user: reactor },
  };
}

export async function normalizeDiscordActionEvent(
  input: DiscordActionInbound,
  deps: DiscordNormalizationDeps,
): Promise<GenericChatActionEvent | undefined> {
  const place = messagePlace(input.message, deps);
  if (!place) return undefined;
  const actor = await normalizedUser(input.user, place.kind === "dm", deps);
  const author = await messageAuthor(input.message, deps);
  if (!actor || !author) return undefined;
  const chat = chatFor(input.message, actor, deps);
  if (!chat) return undefined;
  return {
    protocol: 2,
    event_id: input.eventId,
    type: "action.invoked",
    account: deps.account,
    chat,
    ...(place.kind === "group" && place.threadId ? { thread_id: place.threadId } : {}),
    message: messageBody(input.message, author),
    action: { id: input.actionId, user: actor },
  };
}

const DISCORD_EPOCH_MS = 1_420_070_400_000n;

export function discordSnowflakeDate(id: string): Date {
  return new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS));
}

export async function normalizeDiscordDeletionEvent(
  input: DiscordDeletionInbound,
  deps: DiscordNormalizationDeps,
): Promise<GenericChatEvent | undefined> {
  if (!isDiscordId(input.messageId)) return undefined;
  const place = messagePlace(input, deps);
  if (!place) return undefined;
  const bot = { ...deps.bot, id: deps.bot.id, bot: true, member: true };
  let members: GenericChatUser[] = [bot];
  if (place.kind === "dm") {
    if (!input.recipient || input.recipient.id === deps.bot.id) return undefined;
    const person = await normalizedUser(input.recipient, true, deps);
    if (!person) return undefined;
    members = [person, bot];
  }
  return {
    protocol: 2,
    event_id: input.eventId,
    type: "message.deleted",
    account: deps.account,
    chat: { id: place.chatId, kind: place.kind, members },
    ...(place.kind === "group" && place.threadId ? { thread_id: place.threadId } : {}),
    message: {
      id: input.messageId,
      user: bot,
      body: "",
      mentions_agent: false,
      app_post: false,
      files: [],
      created_at: discordSnowflakeDate(input.messageId).toISOString(),
    },
  };
}

export function discordReactionName(name: string | null, id: string | null) {
  return name || id || "emoji";
}

export function discordEventId(...parts: readonly string[]) {
  return ["discord", ...parts].join(":");
}

export function discordShouldHandleGuild(guildId: string | null | undefined, boundGuildId: string) {
  return guildId === undefined || guildId === null || guildId === boundGuildId;
}
