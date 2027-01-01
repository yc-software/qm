import { isObj } from "../util/objects.ts";
import type { SlackFile } from "./attachments.ts";

function rec(v: unknown): Record<string, unknown> | undefined {
  return isObj(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function parseEventId(body: unknown): string | undefined {
  return str(rec(body)?.event_id);
}

export interface SlackMessageEvent {
  blocks?: unknown[];
  channel: string;
  channel_type?: string;
  subtype?: string;
  hidden?: boolean;
  user?: string;
  username?: string;
  bot_id?: string;
  bot_profile?: { name?: string };
  client_msg_id?: string;
  text?: string;
  ts: string;
  edited?: { ts?: string };
  thread_ts?: string;
  deleted_ts?: string;
  files: SlackFile[];
  message?: SlackMessageEvent;
  previous_message?: { user?: string; bot_id?: string; thread_ts?: string; text?: string; blocks?: unknown[] };
}

function fileList(v: unknown): SlackFile[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    console.error("[slack] dropping malformed files list on a message event (expected an array)");
    return [];
  }
  return v;
}

export function parseMessageEvent(event: unknown): SlackMessageEvent {
  const e = rec(event) ?? {};
  const botProfile = rec(e.bot_profile);
  const prev = rec(e.previous_message);
  const nested = rec(e.message);
  return {
    ...e,
    channel: str(e.channel) ?? "",
    channel_type: str(e.channel_type),
    subtype: str(e.subtype),
    hidden: e.hidden === true,
    user: str(e.user),
    username: str(e.username),
    bot_id: str(e.bot_id),
    bot_profile: botProfile ? { ...botProfile, name: str(botProfile.name) } : undefined,
    client_msg_id: str(e.client_msg_id),
    text: str(e.text),
    ts: str(e.ts) ?? "",
    thread_ts: str(e.thread_ts),
    deleted_ts: str(e.deleted_ts),
    files: fileList(e.files),
    message: nested ? parseMessageEvent(nested) : undefined,
    previous_message: prev
      ? {
          ...(Array.isArray(prev.blocks) ? { blocks: prev.blocks } : {}),
          user: str(prev.user),
          bot_id: str(prev.bot_id),
          thread_ts: str(prev.thread_ts),
          ...(typeof prev.text === "string" ? { text: prev.text } : {}),
        }
      : undefined,
  };
}

export interface SlackReactionEvent {
  user?: string;
  reaction?: string;
  item_user?: string;
  item?: { type?: string; channel?: string; ts?: string };
  event_ts?: string;
}

export function parseReactionEvent(event: unknown): SlackReactionEvent {
  const e = rec(event) ?? {};
  const item = rec(e.item);
  return {
    user: str(e.user),
    reaction: str(e.reaction),
    item_user: str(e.item_user),
    item: item ? { type: str(item.type), channel: str(item.channel), ts: str(item.ts) } : undefined,
    event_ts: str(e.event_ts),
  };
}

interface SlackLifecycleEvent {
  user?: string;
  channel?: string;
  eventTs?: string;
}

export function parseLifecycleEvent(event: unknown): SlackLifecycleEvent {
  const e = rec(event) ?? {};
  return {
    user: str(e.user),
    channel: str(e.channel) ?? str(rec(e.channel)?.id),
    eventTs: str(e.event_ts),
  };
}

interface SlackInteraction {
  clickerId: string;
  channel?: string;
  messageTs?: string;
  messageThreadTs?: string;
  messageBlocks: Array<Record<string, unknown>>;
  ephemeral: boolean;
  triggerId?: string;
  view?: { id?: string; privateMetadata?: string };
}

export function parseInteractionBody(body: unknown): SlackInteraction {
  const b = rec(body) ?? {};
  const message = rec(b.message);
  const view = rec(b.view);
  return {
    clickerId: String(rec(b.user)?.id ?? ""),
    channel: str(rec(b.channel)?.id),
    messageTs: str(message?.ts),
    messageThreadTs: str(message?.thread_ts),
    messageBlocks: (Array.isArray(message?.blocks) ? message.blocks : [])
      .map(rec)
      .filter((block) => block !== undefined),
    ephemeral: rec(b.container)?.is_ephemeral === true,
    triggerId: str(b.trigger_id),
    ...(view ? { view: { id: str(view.id), privateMetadata: str(view.private_metadata) } } : {}),
  };
}

export function parseBlockAction<T extends string>(
  action: unknown,
  actionIds: readonly T[],
): { actionId: T; value: string } | undefined {
  const a = rec(action) ?? {};
  const raw = str(a.action_id);
  const actionId = actionIds.find((id) => id === raw);
  return actionId === undefined ? undefined : { actionId, value: String(a.value ?? "") };
}

function slackBotProfileName(m: { bot_profile?: unknown }): string | undefined {
  const name =
    m.bot_profile && typeof m.bot_profile === "object" ? (m.bot_profile as { name?: unknown }).name : undefined;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

function slackUsername(m: { username?: unknown }): string | undefined {
  return (typeof m.username === "string" && m.username.trim()) || undefined;
}

export function slackBotName(m: { username?: unknown; bot_profile?: unknown }): string | undefined {
  return slackUsername(m) ?? slackBotProfileName(m);
}

export function slackCustomBotName(
  m: { username?: unknown; bot_profile?: unknown },
  defaultName?: string,
): string | undefined {
  const username = slackUsername(m);
  const lower = username?.toLowerCase();
  if (lower === slackBotProfileName(m)?.toLowerCase() || lower === defaultName?.trim().toLowerCase()) return undefined;
  return username;
}

export interface SlackHistoryMessage {
  blocks?: unknown[];
  edited?: { ts?: string };
  ts?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  subtype?: string;
  text?: string;
  thread_ts?: string;
  reply_count?: unknown;
  reactions?: unknown;
  files?: SlackFile[];
}

export function parseMessageList(res: unknown): { messages: SlackHistoryMessage[]; hasMore: boolean } {
  const r = rec(res);
  const list = r?.messages;
  return { messages: Array.isArray(list) ? list : [], hasMore: Boolean(r?.has_more) };
}

function arrayOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function parseUploadedFileIds(res: unknown): string[] {
  return arrayOf(rec(res)?.files).flatMap((upload) =>
    arrayOf(rec(upload)?.files).flatMap((file) => str(rec(file)?.id) ?? []),
  );
}

export function channelShareTs(res: unknown, channel: string): string | undefined {
  const shares = rec(rec(rec(res)?.file)?.shares) ?? {};
  for (const list of [rec(shares.public)?.[channel], rec(shares.private)?.[channel]]) {
    if (list == null) continue;
    if (!Array.isArray(list)) throw new TypeError("malformed file.shares entry (expected an array)");
    const ts = list.map((s) => str(rec(s)?.ts)).find((value) => value !== undefined);
    if (ts) return ts;
  }
  return undefined;
}

export function parseChannelPage(res: unknown): Array<{ id?: string; is_member?: boolean }> {
  const channels = rec(res)?.channels;
  return Array.isArray(channels) ? channels : [];
}

export const SLACK_AUTH_ERRORS: ReadonlySet<string> = new Set([
  "not_authed",
  "invalid_auth",
  "token_expired",
  "token_revoked",
  "account_inactive",
]);

export function isDirectChannelType(channelType: unknown): boolean {
  return channelType === "im" || channelType === "mpim";
}

export function slackErrorCode(err: unknown): string | undefined {
  return str(rec(rec(err)?.data)?.error);
}

export function slackRetryAfterMs(err: unknown): number | undefined {
  if (rec(err)?.code !== "slack_webapi_rate_limited_error") return undefined;
  const ms = Number(rec(err)?.retryAfter) * 1000;
  return Number.isFinite(ms) ? ms : 0;
}
