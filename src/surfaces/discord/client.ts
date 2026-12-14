import { createHash } from "node:crypto";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  DiscordjsError,
  DiscordjsErrorCodes,
  RESTJSONErrorCodes,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type MessageCreateOptions,
  type MessageEditOptions,
  type MessageMentionOptions,
  type Snowflake,
} from "discord.js";
import { refusedStatus } from "../../delivery/relay.ts";
import { responseBytes } from "../attachments.ts";
import { GenericChatHttpError, type GenericChatClient, type GenericChatNativeFile } from "../generic-chat/client.ts";
import { DISCORD, type GenericChatAction } from "../generic-chat/protocol.ts";

type DiscordPost = Parameters<GenericChatClient["post"]>[1];
type DiscordUpdate = Parameters<GenericChatClient["update"]>[1];
type DiscordDelete = Parameters<GenericChatClient["delete"]>[1];
type DiscordTyping = Parameters<GenericChatClient["typing"]>[1];
type DiscordReaction = Parameters<GenericChatClient["react"]>[1];
type CanDm = (guildId: string, userId: string) => Promise<boolean>;

export interface DiscordLimits {
  content: number;
  files: number;
  fileBytes: number;
  totalBytes: number;
}

const MIB = 1024 * 1024;
const DISCORD_LIMITS: DiscordLimits = { content: 2_000, files: 10, fileBytes: 10 * MIB, totalBytes: 25 * MIB };
const DISCORD_BUTTON_ROW_SIZE = 5;
const DISCORD_BUTTON_LIMIT = 25;
const THREAD_NAME_LIMIT = 80;
const OMITTED_SHOWN = 5;
const OMITTED_NAME_LIMIT = 60;
const PLAN_PASSES = 4;
const FULL_REPLY_DESCRIPTION = "Full QM reply";
const FULL_REPLY_FOOTER = "_(Full reply attached.)_";
const TRUNCATED_FOOTER = "_(Reply truncated to fit Discord.)_";
const TRANSFER_TIMEOUT_MS = 300_000;
const UNAVAILABLE = 503;
const REFUSED = 422;
const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const ALLOWED_MENTIONS: MessageMentionOptions = { parse: [], repliedUser: false };

interface DiscordAccount {
  client: Client;
  guild: Guild;
  canDm: CanDm | undefined;
}

interface SendableTextChannel {
  id: Snowflake;
  send(options: MessageCreateOptions): Promise<Message>;
  sendTyping(): Promise<void>;
  messages: { fetch(id: Snowflake): Promise<Message | null> };
}

interface DiscordChannelCandidate {
  id: Snowflake;
  parentId?: Snowflake | null;
  recipientId?: Snowflake | null;
  recipientIds?: readonly Snowflake[];
  isDMBased?: () => boolean;
  isTextBased?: () => boolean;
  isThread?: () => boolean;
}

interface PlannedFile {
  name: string;
  file: Buffer;
  description?: string;
}

export interface DiscordMessagePlan {
  content: string | undefined;
  files: PlannedFile[];
}

type MentionKind = "user" | "role" | "channel";

interface ThreadSource {
  content: string;
  client?: { user?: { id: string } | null };
  mentions?: {
    users?: ReadonlyMap<string, { username: string }>;
    members?: ReadonlyMap<string, { displayName: string }> | null;
    roles?: ReadonlyMap<string, { name: string }>;
    channels?: ReadonlyMap<string, object>;
  };
}

function http(status: number, reason: string): never {
  throw new GenericChatHttpError(status, reason);
}

function missing(cause: unknown): boolean {
  return (
    (cause instanceof DiscordAPIError && cause.status === 404) ||
    (cause instanceof DiscordjsError && cause.code === DiscordjsErrorCodes.GuildChannelUnowned)
  );
}

function forbidden(cause: unknown): boolean {
  return cause instanceof DiscordAPIError && cause.status === 403;
}

function discordRefusal(cause: unknown, what: string): GenericChatHttpError | undefined {
  if (cause instanceof GenericChatHttpError) return cause;
  if (!(cause instanceof DiscordAPIError)) return undefined;
  const detail = `Discord ${cause.status} ${cause.code}: ${cause.message}`;
  if (cause.status === 404) return new GenericChatHttpError(404, `${what} is not available (${detail})`);
  if (cause.status === 403) return new GenericChatHttpError(REFUSED, `discord refused access to ${what} (${detail})`);
  if (refusedStatus(cause.status))
    return new GenericChatHttpError(cause.status, `discord rejected ${what} (${detail})`);
  return undefined;
}

async function discord<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw discordRefusal(cause, what) ?? cause;
  }
}

async function found<T>(
  what: string,
  work: () => Promise<T | null>,
  absent: (cause: unknown) => boolean = missing,
): Promise<T | null> {
  try {
    return await work();
  } catch (cause) {
    if (absent(cause)) return null;
    throw discordRefusal(cause, what) ?? cause;
  }
}

async function fetched<T>(what: string, work: () => Promise<T | null>): Promise<T> {
  const value = await found(what, work);
  if (!value) http(404, `${what} is not available`);
  return value;
}

function discordStyle(style: GenericChatAction["style"]): ButtonStyle {
  if (style === "primary") return ButtonStyle.Primary;
  if (style === "danger") return ButtonStyle.Danger;
  return ButtonStyle.Secondary;
}

function buttonRows(actions: readonly GenericChatAction[] | undefined): MessageCreateOptions["components"] {
  if (!actions?.length) return undefined;
  if (actions.length > DISCORD_BUTTON_LIMIT) http(400, `discord supports at most ${DISCORD_BUTTON_LIMIT} buttons`);
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < actions.length; i += DISCORD_BUTTON_ROW_SIZE) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        actions
          .slice(i, i + DISCORD_BUTTON_ROW_SIZE)
          .map((action) =>
            new ButtonBuilder().setCustomId(action.id).setLabel(action.label).setStyle(discordStyle(action.style)),
          ),
      ),
    );
  }
  return rows;
}

function clip(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join("")}…`;
}

function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function omittedNotice(omitted: readonly GenericChatNativeFile[]): string {
  if (!omitted.length) return "";
  const names = omitted
    .slice(0, OMITTED_SHOWN)
    .map((f) => `${clip(f.name, OMITTED_NAME_LIMIT)} (${mib(f.file.length)})`);
  const more = omitted.length > OMITTED_SHOWN ? `, and ${omitted.length - OMITTED_SHOWN} more` : "";
  return `_(Not attached, over Discord's upload limits: ${names.join(", ")}${more}.)_`;
}

function selectFiles(files: readonly GenericChatNativeFile[], slots: number, bytes: number, perFile: number) {
  const attached: PlannedFile[] = [];
  const omitted: GenericChatNativeFile[] = [];
  let used = 0;
  for (const f of files) {
    const size = f.file.length;
    if (size > perFile || attached.length >= slots || used + size > bytes) omitted.push(f);
    else {
      attached.push({ name: f.name, file: f.file });
      used += size;
    }
  }
  return { attached, omitted };
}

function shortened(body: string, notice: string, footer: string, limit: number): string {
  const tail = [notice, footer].filter(Boolean).join("\n\n");
  const room = limit - tail.length - 2;
  const head =
    room > 0
      ? body
          .slice(0, room)
          .replace(/[\uD800-\uDBFF]$/, "")
          .trimEnd()
      : "";
  return head ? `${head}\n\n${tail}` : clip(tail, limit);
}

export function planDiscordMessage(
  body: string,
  files: readonly GenericChatNativeFile[] = [],
  kept = 0,
  limits: DiscordLimits = DISCORD_LIMITS,
): DiscordMessagePlan {
  const slots = Math.max(0, limits.files - kept);
  let reserved = 0;
  for (let pass = 0; pass < PLAN_PASSES; pass++) {
    const overflowSlot = reserved ? 1 : 0;
    const { attached, omitted } = selectFiles(
      files,
      slots - overflowSlot,
      limits.totalBytes - reserved,
      limits.fileBytes,
    );
    const notice = omittedNotice(omitted);
    const text = [body, notice].filter(Boolean).join("\n\n");
    if (text.length <= limits.content) return { content: text || undefined, files: attached };
    const full = Buffer.from(text);
    if (!slots || full.length > Math.min(limits.fileBytes, limits.totalBytes))
      return { content: shortened(body, notice, TRUNCATED_FOOTER, limits.content), files: attached };
    if (reserved >= full.length)
      return {
        content: shortened(body, notice, FULL_REPLY_FOOTER, limits.content),
        files: [...attached, { name: "qm-reply.txt", file: full, description: FULL_REPLY_DESCRIPTION }],
      };
    reserved = full.length;
  }
  const { attached, omitted } = selectFiles(files, slots, limits.totalBytes, limits.fileBytes);
  return { content: shortened(body, omittedNotice(omitted), TRUNCATED_FOOTER, limits.content), files: attached };
}

function attachmentsFor(files: readonly PlannedFile[]): AttachmentBuilder[] | undefined {
  if (!files.length) return undefined;
  return files.map(
    ({ name, file, description }) => new AttachmentBuilder(file, { name, ...(description ? { description } : {}) }),
  );
}

export function discordThreadName(
  content: string,
  botId?: string,
  names: (kind: MentionKind, id: string) => string | undefined = () => undefined,
): string {
  const title = content
    .replace(/<(@!?|@&|#)(\d+)>/g, (_match, sigil: string, id: string) => {
      if (sigil === "#") return `#${names("channel", id) ?? "channel"}`;
      if (sigil === "@&") return `@${names("role", id) ?? "role"}`;
      return id === botId ? " " : `@${names("user", id) ?? "user"}`;
    })
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  return Array.from(title).slice(0, THREAD_NAME_LIMIT).join("") || "Thread";
}

function threadName(message: ThreadSource): string {
  const { mentions } = message;
  const lookup: Record<MentionKind, (id: string) => string | null | undefined> = {
    user: (id) => mentions?.members?.get(id)?.displayName ?? mentions?.users?.get(id)?.username,
    role: (id) => mentions?.roles?.get(id)?.name,
    channel: (id) => {
      const channel = mentions?.channels?.get(id);
      return channel && "name" in channel && typeof channel.name === "string" ? channel.name : undefined;
    },
  };
  return discordThreadName(message.content, message.client?.user?.id, (kind, id) => lookup[kind](id) ?? undefined);
}

function stableNonce(account: string, message: DiscordPost): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        account,
        message.client_message_id,
        message.chat_id,
        message.thread_id,
        message.recipient_user_id,
        message.body,
        message.files?.map((file) => [file.name, file.mimetype, file.file.length]),
      ]),
    )
    .digest("base64url")
    .slice(0, 25);
}

function messageOptions(account: string, message: DiscordPost): MessageCreateOptions {
  const plan = planDiscordMessage(message.body, message.files);
  return {
    content: plan.content,
    files: attachmentsFor(plan.files),
    components: buttonRows(message.actions),
    allowedMentions: ALLOWED_MENTIONS,
    nonce: stableNonce(account, message),
    enforceNonce: true,
  };
}

function editOptions(message: DiscordUpdate, target: Message): MessageEditOptions {
  const retained = target.attachments.filter((a) => a.description !== FULL_REPLY_DESCRIPTION);
  const plan = planDiscordMessage(message.body, [], retained.size);
  const files = attachmentsFor(plan.files);
  return {
    content: plan.content ?? null,
    attachments: retained.map(({ id }) => ({ id })),
    ...(files ? { files } : {}),
    components: buttonRows(message.actions),
    allowedMentions: ALLOWED_MENTIONS,
  };
}

async function accountFor(
  getClient: (account: string) => Client | undefined,
  account: string,
  canDm: CanDm | undefined,
): Promise<DiscordAccount> {
  const client = getClient(account);
  if (!client) http(UNAVAILABLE, `discord client for guild ${account} is not connected`);
  const guild = await fetched(`discord guild ${account}`, () => client.guilds.fetch(account));
  return { client, guild, canDm };
}

function assertSendable(channel: unknown, label: string): SendableTextChannel {
  const maybe = channel as DiscordChannelCandidate | null;
  if (!maybe?.isTextBased?.()) http(400, `${label} is not a text channel`);
  return channel as SendableTextChannel;
}

async function guildChannel(
  guild: Guild,
  id: Snowflake,
  label = `discord channel ${id}`,
): Promise<SendableTextChannel> {
  return assertSendable(await fetched(label, () => guild.channels.fetch(id)), label);
}

async function memberFor(guild: Guild, userId: Snowflake): Promise<GuildMember> {
  return fetched(`discord user ${userId} as a member of guild ${guild.id}`, () =>
    guild.members.fetch({ user: userId, force: true }),
  );
}

function dmRecipient(channel: unknown): Snowflake {
  const dm = channel as DiscordChannelCandidate | null;
  if (!dm?.isDMBased?.()) http(400, `discord channel ${dm?.id ?? "unknown"} is not a DM`);
  const ids = dm.recipientIds ?? (dm.recipientId ? [dm.recipientId] : []);
  if (ids.length !== 1) http(400, `discord DM ${dm.id} is not one-to-one`);
  return ids[0]!;
}

async function validatedDm(
  account: DiscordAccount,
  channel: unknown,
  recipientId: Snowflake | undefined,
  gated = true,
): Promise<SendableTextChannel> {
  const actual = dmRecipient(channel);
  if (recipientId && actual !== recipientId) http(REFUSED, `discord DM does not belong to recipient ${recipientId}`);
  await memberFor(account.guild, actual);
  if (gated && account.canDm && !(await account.canDm(account.guild.id, actual)))
    http(REFUSED, `discord user ${actual} may no longer receive private QM messages`);
  return assertSendable(channel, `discord DM ${actual}`);
}

async function dmForRecipient(account: DiscordAccount, userId: Snowflake): Promise<SendableTextChannel> {
  const member = await memberFor(account.guild, userId);
  return validatedDm(account, await discord(`a DM with discord user ${userId}`, () => member.createDM()), userId);
}

async function dmByChannel(
  account: DiscordAccount,
  channelId: Snowflake,
  recipientId?: Snowflake,
  gated = true,
): Promise<SendableTextChannel> {
  const channel = await fetched(`discord DM ${channelId}`, () => account.client.channels.fetch(channelId));
  return validatedDm(account, channel, recipientId, gated);
}

function assertThreadUnder(channel: unknown, parentId: Snowflake, threadId: Snowflake): SendableTextChannel {
  const maybe = channel as DiscordChannelCandidate | null;
  if (!maybe?.isThread?.()) http(400, `discord channel ${threadId} is not a thread`);
  if (maybe.parentId !== parentId) http(400, `discord thread ${threadId} is not under channel ${parentId}`);
  return assertSendable(channel, `discord thread ${threadId}`);
}

async function existingThread(guild: Guild, parentId: Snowflake, threadId: Snowflake): Promise<SendableTextChannel> {
  const channel = await fetched(`discord thread ${threadId}`, () => guild.channels.fetch(threadId));
  return assertThreadUnder(channel, parentId, threadId);
}

function threadAlreadyCreated(cause: unknown): boolean {
  return cause instanceof DiscordAPIError && cause.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage;
}

async function sendThread(guild: Guild, parentId: Snowflake, threadId: Snowflake): Promise<SendableTextChannel> {
  const label = `discord thread ${threadId}`;
  const existing = await found(label, () => guild.channels.fetch(threadId));
  if (existing) return assertThreadUnder(existing, parentId, threadId);
  const parent = await guildChannel(guild, parentId);
  const source = await fetched(`discord thread source message ${threadId}`, () => parent.messages.fetch(threadId));
  if (source.thread) return assertThreadUnder(source.thread, parentId, threadId);
  const started = await source.startThread({ name: threadName(source) }).catch(async (cause: unknown) => {
    if (!threadAlreadyCreated(cause)) throw discordRefusal(cause, label) ?? cause;
    const raced = await found(label, () => guild.channels.fetch(threadId, { force: true }));
    if (!raced) http(UNAVAILABLE, `${label} was just created elsewhere and is not readable yet`);
    return raced;
  });
  return assertThreadUnder(started, parentId, threadId);
}

async function destination(
  account: DiscordAccount,
  message: Pick<DiscordPost, "chat_id" | "thread_id" | "recipient_user_id">,
) {
  if (message.recipient_user_id) {
    const channel = await found(
      `discord channel ${message.chat_id}`,
      () => account.client.channels.fetch(message.chat_id),
      (cause) => missing(cause) || forbidden(cause),
    );
    if ((channel as DiscordChannelCandidate | null)?.isDMBased?.())
      return validatedDm(account, channel, message.recipient_user_id);
    return dmForRecipient(account, message.recipient_user_id);
  }
  const channel = await found(`discord channel ${message.chat_id}`, () =>
    account.guild.channels.fetch(message.chat_id),
  );
  if (!channel) return dmByChannel(account, message.chat_id);
  const base = assertSendable(channel, `discord channel ${message.chat_id}`);
  if (!message.thread_id) return base;
  return sendThread(account.guild, message.chat_id, message.thread_id);
}

async function messageChannel(
  account: DiscordAccount,
  target: DiscordDelete,
  gated: boolean,
): Promise<SendableTextChannel> {
  const { chat_id: chatId, message_id: messageId, thread_id: threadId } = target;
  if (threadId && threadId !== messageId) return existingThread(account.guild, chatId, threadId);
  const channel = await found(`discord channel ${chatId}`, () => account.guild.channels.fetch(chatId));
  return channel
    ? assertSendable(channel, `discord channel ${chatId}`)
    : dmByChannel(account, chatId, undefined, gated);
}

async function editableMessage(account: DiscordAccount, message: DiscordDelete, gated = true): Promise<Message> {
  const channel = await messageChannel(account, message, gated);
  return fetched(`discord message ${message.message_id}`, () => channel.messages.fetch(message.message_id));
}

function cdnUrl(raw: string | undefined): string {
  if (!raw) http(400, "discord attachment is missing its CDN URL");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    http(400, "discord attachment URL is invalid");
  }
  if (url.protocol !== "https:" || !DISCORD_CDN_HOSTS.has(url.hostname))
    http(400, "discord attachment URL is not a Discord CDN URL");
  return url.href;
}

function ok(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return extra;
}

export const DISCORD_HOST = {
  surface: DISCORD,
  label: "Discord",
  groupsAreExternal: true,
  nativeFiles: true,
  mentionSyntax: "Use names when addressing people. QM does not ping Discord users, roles, or everyone in its replies.",
} as const;

export function createDiscordClient(
  getClient: (account: string) => Client | undefined,
  canDm?: CanDm,
): GenericChatClient {
  const connect = (accountId: string) => accountFor(getClient, accountId, canDm);
  return {
    surface: DISCORD_HOST.surface,
    groupsAreExternal: DISCORD_HOST.groupsAreExternal,
    nativeFiles: DISCORD_HOST.nativeFiles,
    async post(accountId, message) {
      if (message.file_ids?.length) http(400, "discord uses native file uploads, not generic file ids");
      const account = await connect(accountId);
      const channel = await destination(account, message);
      const sent = await discord(`discord channel ${channel.id}`, () =>
        channel.send(messageOptions(accountId, message)),
      );
      return ok({ message_id: sent.id });
    },
    async update(accountId, message) {
      const account = await connect(accountId);
      const target = await editableMessage(account, message);
      await discord(`discord message ${target.id}`, () => target.edit(editOptions(message, target)));
      return ok();
    },
    async delete(accountId, message) {
      const account = await connect(accountId);
      const target = await editableMessage(account, message, false);
      await discord(`discord message ${target.id}`, () => target.delete());
      return ok();
    },
    async pin(accountId, message) {
      const account = await connect(accountId);
      const target = await editableMessage(account, message);
      await discord(`discord message ${target.id}`, () => target.pin());
      return ok();
    },
    async typing(accountId, state) {
      if (!state.typing) return ok();
      const account = await connect(accountId);
      const channel = await destination(account, state as DiscordTyping & Pick<DiscordPost, "recipient_user_id">);
      await discord(`discord channel ${channel.id}`, () => channel.sendTyping());
      return ok();
    },
    async react(accountId, reaction: DiscordReaction, change) {
      const account = await connect(accountId);
      const target = await editableMessage(account, {
        chat_id: reaction.chat_id,
        message_id: reaction.message_id,
        thread_id: reaction.thread_id,
      });
      await discord(`discord message ${target.id}`, async () => {
        if (change.on) await target.react(change.emoji);
        else await target.reactions.resolve(change.emoji)?.users.remove();
      });
      return ok();
    },
    async downloadFile(accountId, file) {
      await connect(accountId);
      return responseBytes(
        await fetch(cdnUrl(file.url), { redirect: "error", signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) }),
      );
    },
    async fileUrl() {
      http(400, "discord file URLs are handled by the discord client");
    },
    async upload() {
      http(400, "discord uses native file uploads");
    },
  };
}
