import { isObj } from "../util/objects.ts";
import { LRUCache } from "lru-cache";
import { decodeSlackEntities } from "./mrkdwn.ts";

export const SLACK_STATUS_TASK_PREFIX = "qm_status:";

export function isOwnSlackMessage(
  message: { user?: string; bot_id?: string },
  botUserId: string,
  ownBotId = "",
): boolean {
  return Boolean((botUserId && message.user === botUserId) || (ownBotId && message.bot_id === ownBotId));
}

interface StatusBearing {
  user?: string;
  bot_id?: string;
  blocks?: unknown[];
  text?: string;
}

const isStatusBlock = (block: unknown): boolean =>
  isObj(block) && typeof block.task_id === "string" && block.task_id.startsWith(SLACK_STATUS_TASK_PREFIX);

const carriesStatus = (message: StatusBearing): boolean =>
  Array.isArray(message.blocks) && message.blocks.some(isStatusBlock);

export function isOwnStatusCard(message: StatusBearing, botUserId: string, ownBotId = ""): boolean {
  return (
    isOwnSlackMessage(message, botUserId, ownBotId) &&
    carriesStatus(message) &&
    (message.blocks ?? []).every(isStatusBlock)
  );
}

export function isOwnStatusEvent(
  event: StatusBearing & { message?: StatusBearing; previous_message?: StatusBearing },
  botUserId: string,
  ownBotId = "",
): boolean {
  const { message: now, previous_message: was } = event;
  if (isOwnStatusCard(now ?? was ?? event, botUserId, ownBotId)) return true;
  return Boolean(
    now &&
    was &&
    isOwnSlackMessage(now, botUserId, ownBotId) &&
    now.text === was.text &&
    (carriesStatus(now) || carriesStatus(was)),
  );
}

export function mentionsBot(text: string, botUserId: string): boolean {
  return botUserId ? text.includes(`<@${botUserId}>`) : false;
}

type Bot = { botUserId: string; ownBotId: string };

export function writtenByAny(bots: readonly Bot[], m: { user?: string; bot_id?: string }): boolean {
  return bots.some((b) => isOwnSlackMessage(m, b.botUserId, b.ownBotId));
}

export function mentionsAny(bots: readonly Bot[], text: string): boolean {
  return bots.some((b) => mentionsBot(text, b.botUserId));
}

export function threadHasBotStake(
  messages: readonly { user?: string; bot_id?: string; text?: string }[],
  botUserId: string,
  ownBotId = "",
): boolean {
  if (!botUserId && !ownBotId) return false;
  return messages.some(
    (m) =>
      isOwnSlackMessage(m, botUserId, ownBotId) || mentionsBot(decodeSlackEntities(String(m.text ?? "")), botUserId),
  );
}

export function isBotAuthored(m: { bot_id?: string; bot_profile?: unknown; subtype?: string }): boolean {
  return Boolean(m.bot_id || m.bot_profile || m.subtype === "bot_message");
}

export function shouldProcessMessage(
  m: { subtype?: string; bot_id?: string; user?: string },
  botUserId: string,
  ownBotId = "",
): boolean {
  if (isOwnSlackMessage(m, botUserId, ownBotId)) return false;
  if (m.subtype && m.subtype !== "file_share" && m.subtype !== "thread_broadcast" && m.subtype !== "bot_message")
    return false;
  return true;
}

export function shouldMirrorMessage(m: { hidden?: boolean; subtype?: string; ts?: string }): boolean {
  return (
    Boolean(m.ts) &&
    m.hidden !== true &&
    !["message_changed", "message_deleted", "message_replied", "tombstone"].includes(m.subtype ?? "")
  );
}

export function isGroupMembershipMessage(m: { channel_type?: string; subtype?: string }): boolean {
  return m.channel_type === "mpim" && (m.subtype === "group_join" || m.subtype === "group_leave");
}

export function channelPrivacyChange(m: {
  channel?: string;
  subtype?: string;
}): { channel: string; isPrivate: boolean } | null {
  if (!m.channel) return null;
  if (m.subtype === "channel_convert_to_private") return { channel: m.channel, isPrivate: true };
  if (m.subtype === "channel_convert_to_public") return { channel: m.channel, isPrivate: false };
  return null;
}

export function createRefreshCoalescer(run: () => Promise<void>): () => Promise<void> {
  let requested = 0;
  let active: Promise<void> | undefined;
  return function refresh(): Promise<void> {
    requested++;
    if (!active) {
      active = (async function drain(): Promise<void> {
        let completed: number;
        try {
          do {
            completed = requested;
            await run();
          } while (completed !== requested);
        } finally {
          active = undefined;
        }
        if (completed !== requested) return refresh();
      })();
    }
    return active;
  };
}

export { inboundFileName as slackFileName } from "../surfaces/attachments.ts";

export function hasContent(text: string, files: readonly unknown[]): boolean {
  return text.trim().length > 0 || files.length > 0;
}

export function isThreadReply(m: { thread_ts?: string; ts?: string }): boolean {
  return Boolean(m.thread_ts) && m.thread_ts !== m.ts;
}

export interface ThreadTracker {
  get(channel: string, threadTs: string): boolean | undefined;
  mark(channel: string, threadTs: string, present: boolean): void;
}

const THREAD_NO_STAKE_TTL_MS = 5 * 60_000;

export function createThreadTracker(opts: { negativeTtlMs?: number } = {}): ThreadTracker {
  const negativeTtlMs = opts.negativeTtlMs ?? THREAD_NO_STAKE_TTL_MS;
  const cache = new LRUCache<string, boolean>({ max: 10_000 });
  const keyOf = (channel: string, threadTs: string): string => `${channel}:${threadTs}`;
  return {
    get(channel, threadTs) {
      return cache.get(keyOf(channel, threadTs));
    },
    mark(channel, threadTs, present) {
      cache.set(keyOf(channel, threadTs), present, present ? undefined : { ttl: negativeTtlMs });
    },
  };
}

export type SlackConversationKind = "dm" | "channel" | "group";

export function dmThreadRef(channel: string, threadTs?: string): string {
  return threadTs ? `dm:${channel}:${threadTs}` : `dm:${channel}`;
}

export function dmThreadOpener(threadRef: string): { recipientThreadRef: string; messageTs: string } | undefined {
  const [kind, channel, threadTs, ...rest] = threadRef.split(":");
  if (kind !== "dm" || !channel || !threadTs || rest.length) return undefined;
  return { recipientThreadRef: dmThreadRef(channel), messageTs: threadTs };
}

export function channelThreadRef(conversationKind: SlackConversationKind, channel: string, root: string): string {
  return `${conversationKind === "group" ? "grp" : "ch"}:${channel}:${root}`;
}

export function slackThreadRefCandidates(channel: string, ts: string, threadTs?: string): string[] {
  const root = threadTs || ts;
  return [
    ...new Set([
      dmThreadRef(channel),
      dmThreadRef(channel, root),
      channelThreadRef("channel", channel, root),
      channelThreadRef("group", channel, root),
    ]),
  ];
}

export interface SlackThreadRef {
  container: string;
  root?: string;
}

export function parseSlackThreadRef(threadRef: string): SlackThreadRef | null {
  const m = /^(?:dm|ch|grp):([^:]+)(?::(.+))?$/.exec(threadRef);
  if (!m) return null;
  return { container: m[1]!, ...(m[2] ? { root: m[2] } : {}) };
}

export function dedupeKey(e: { event_id?: string; client_msg_id?: string; channel?: string; ts?: string }): string {
  if (e.channel && e.ts) return `${e.channel}:${e.ts}`;
  return e.event_id || e.client_msg_id || `${e.channel ?? ""}:${e.ts ?? ""}`;
}

export function createDeduper(max = 500): { seen(key: string): boolean; forget(key: string): void } {
  const cache = new LRUCache<string, true>({ max });
  return {
    seen(key: string): boolean {
      if (cache.has(key)) return true;
      cache.set(key, true);
      return false;
    },
    forget(key: string): void {
      cache.delete(key);
    },
  };
}

export async function dedupedRun(
  deduper: { seen(key: string): boolean; forget(key: string): void },
  key: string,
  run: () => Promise<void>,
  onError: (err: unknown) => void,
): Promise<boolean> {
  if (deduper.seen(key)) return false;
  try {
    await run();
  } catch (err) {
    deduper.forget(key);
    onError(err);
  }
  return true;
}
