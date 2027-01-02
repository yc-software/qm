import { escapeSlackText } from "./mrkdwn.ts";
import { isOwnStatusCard, writtenByAny } from "./message-gating.ts";
import { slackMessageToIngestEvent } from "./mirror.ts";
import { SHARED_SLACK_HISTORY_LIMIT, slackHistoryRateLimitMessage } from "./history-rate-limit.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { CachedMessage } from "../surface-cache/types.ts";
import type { BotIdentity, Directory } from "./directory.ts";
import type { SlackHistoryMessage } from "./payloads.ts";
import { parseMessageList } from "./payloads.ts";
import { swallow, swallowAs } from "../util/errors.ts";

interface SlackHistoryPage {
  raw: SlackHistoryMessage[];
  hasMore: boolean;
  note?: string;
}

export type SlackHistoryReader = (
  client: any,
  channel: string,
  threadTs?: string,
  before?: string,
  expandThreads?: boolean,
  live?: boolean,
) => Promise<SlackHistoryPage>;

async function withThreadReplies<T extends { ts?: string }>(
  roots: T[],
  replies: (m: T) => number,
  thread: (ts: string) => Promise<{ messages: T[] } | undefined>,
): Promise<T[]> {
  const parents = roots.filter((m) => m.ts && replies(m) > 0).slice(-5);
  const threads = await Promise.all(parents.map((m) => thread(m.ts!)));
  const messages = [...roots, ...threads.flatMap((t) => t?.messages ?? [])].filter((m) => m.ts);
  return [...new Map(messages.map((m) => [m.ts, m])).values()];
}

const MIRROR_CONTEXT_NOTE =
  "Context comes from stored Slack events. Earlier messages, missed events, reactions, and attachment details may be absent; this is not a complete Slack history.";

export function createSlackHistoryReader(deps: {
  core: SlackCoreClient;
  ids: BotIdentity;
  siblings?(): BotIdentity[];
  directory: Pick<Directory, "isAllInternalRoom">;
  externalParticipantsEnabled(): Promise<boolean>;
  externalAccess?: boolean;
  managed?: boolean;
  historyLimit?: number;
  setupUrl?: string;
  historyClient?: { conversations: { history(args: any): Promise<unknown>; replies(args: any): Promise<unknown> } };
}): SlackHistoryReader {
  const limit = deps.managed ? SHARED_SLACK_HISTORY_LIMIT : (deps.historyLimit ?? 200);
  async function liveHistory(
    client: any,
    channel: string,
    threadTs?: string,
    before?: string,
    expandThreads = false,
    pageLimit = limit,
  ): Promise<SlackHistoryPage> {
    const historyClient = deps.historyClient ?? client;
    const paging = { channel, limit: pageLimit, ...(before ? { latest: before, inclusive: false } : {}) };
    const page = parseMessageList(
      threadTs
        ? await historyClient.conversations.replies({ ...paging, ts: threadTs })
        : await historyClient.conversations.history(paging),
    );
    const own = (m: SlackHistoryMessage) => isOwnStatusCard(m, deps.ids.botUserId, deps.ids.ownBotId);
    page.messages = page.messages.filter((m) => !own(m));
    const raw = threadTs ? page.messages : page.messages.slice().reverse();
    if (threadTs || !expandThreads) return { raw, hasMore: page.hasMore };
    const messages = await withThreadReplies(
      raw,
      (m) => Number(m.reply_count),
      (ts) =>
        historyClient.conversations
          .replies({ channel, ts, limit })
          .then(parseMessageList)
          .catch(swallowAs("slack: history thread expansion", undefined)),
    );
    return { raw: messages.filter((m) => !own(m)), hasMore: page.hasMore };
  }

  async function mirrorHistory(
    channel: string,
    threadTs?: string,
    before?: string,
    expandThreads = false,
    pageLimit = 200,
  ): Promise<{ messages: CachedMessage[]; hasMore: boolean }> {
    const read = deps.core.readSurfaceMessages!;
    const options = { limit: pageLimit + 1, ...(before ? { before } : {}) };
    if (threadTs) {
      const [parents, replies] = await Promise.all([
        read(channel, { at: threadTs, ...(before ? { before } : {}) }),
        read(channel, { ...options, sub: threadTs, oldestFirst: true }),
      ]);
      const rows = [...parents, ...replies];
      return { messages: rows.slice(0, pageLimit), hasMore: rows.length > pageLimit };
    }
    const rootPage = await read(channel, { ...options, channelHistory: true });
    const roots = rootPage.slice(-pageLimit);
    const hasMore = rootPage.length > pageLimit;
    if (!expandThreads) return { messages: roots, hasMore };
    const thread = (ts: string) => mirrorHistory(channel, ts, undefined, false, pageLimit);
    return { messages: await withThreadReplies(roots, (m) => m.replyCount ?? 0, thread), hasMore };
  }

  async function canPersistChannel(client: any, channel: string): Promise<boolean> {
    if (await deps.externalParticipantsEnabled()) return true;
    try {
      return await deps.directory.isAllInternalRoom(client, channel);
    } catch (error) {
      swallow("slack: history room gate", error);
      return false;
    }
  }

  async function remember(channel: string, messages: SlackHistoryMessage[]): Promise<void> {
    if (!messages.length || !deps.core.rememberSurfaceHistory) return;
    await deps.core
      .rememberSurfaceHistory(
        messages
          .filter((m) => m.ts)
          .map((m) =>
            slackMessageToIngestEvent({ ...m, channel }, deps.ids, { handled: true, siblings: deps.siblings?.() }),
          ),
      )
      .catch((error) => swallow("slack: history mirror ingest", error));
  }

  const backfilled = new Set<string>();
  return async (client, channel, threadTs, before, expandThreads, live) => {
    if (live) {
      const page = await liveHistory(client, channel, threadTs, before, expandThreads);
      if (threadTs && page.hasMore)
        throw new Error("Live Slack thread exceeds the history limit; its replies could not be read completely.");
      return page;
    }
    if (deps.externalAccess) {
      const page = await liveHistory(client, channel, threadTs, before, expandThreads);
      return {
        ...page,
        ...(page.hasMore ? { note: "Slack history is truncated; older messages may be absent." } : {}),
      };
    }
    const key = threadTs ? `${channel}:${threadTs}` : channel;
    let mirrored: SlackHistoryMessage[] = [];
    let mirrorResult: SlackHistoryPage | undefined;
    const deleted = new Set<string>();
    if (deps.core.readSurfaceMessages) {
      try {
        const mirrorPage = await mirrorHistory(channel, threadTs, before, expandThreads);
        const rows = mirrorPage.messages;
        mirrored = rows
          .filter((m) => !m.deleted && (!before || m.ts < before))
          .map((m) => ({ m, by: { user: m.authorId, bot_id: m.botId } }))
          .map(({ m, by }) => ({ m, own: m.self && (!(by.user || by.bot_id) || writtenByAny([deps.ids], by)) }))
          .map(({ m, own }) => ({
            ts: m.ts,
            ...(m.subtype !== undefined ? { subtype: m.subtype } : {}),
            text: escapeSlackText(m.text),
            ...(m.sub ? { thread_ts: m.sub } : {}),
            ...(own || m.authorId ? { user: own ? deps.ids.botUserId : m.authorId } : {}),
            ...(m.authorName ? { username: m.authorName } : {}),
            ...(m.bot ? { bot_id: m.botId ?? (own ? deps.ids.ownBotId : "mirrored-bot") } : {}),
            ...(m.files?.length
              ? {
                  files: m.files.map((f) => ({
                    id: f.fileId,
                    name: f.name,
                    title: f.title,
                    size: f.size,
                    mimetype: f.mimetype,
                  })),
                }
              : {}),
          }));
        if (mirrored.length && (!threadTs || rows.some((m) => m.ts === threadTs) || before)) {
          mirrorResult = {
            raw: mirrored,
            hasMore: mirrorPage.hasMore,
            note: MIRROR_CONTEXT_NOTE,
          };
          if (before) return mirrorResult;
        }
      } catch (error) {
        swallow("slack: mirror context read", error);
      }
    }
    if (!before && backfilled.has(key))
      return mirrorResult ?? { raw: mirrored, hasMore: true, note: MIRROR_CONTEXT_NOTE };
    const allowPersist = await canPersistChannel(client, channel);
    try {
      if (allowPersist && !before) backfilled.add(key);
      const page = await liveHistory(
        client,
        channel,
        threadTs,
        before,
        false,
        mirrorResult ? Math.min(limit, SHARED_SLACK_HISTORY_LIMIT) : limit,
      );
      if (allowPersist) await remember(channel, page.raw);
      if (allowPersist && deps.core.readSurfaceMessages && page.raw.length) {
        const stored = await deps.core.readSurfaceMessages(channel, {
          timestamps: page.raw.flatMap((m) => (m.ts ? [m.ts] : [])),
          limit: page.raw.length,
          includeDeleted: true,
        });
        for (const row of stored) if (row.deleted) deleted.add(row.ts);
      }
      const byTs = new Map<string, SlackHistoryMessage>();
      for (const message of [...mirrored, ...page.raw]) {
        if (!message.ts || deleted.has(message.ts)) continue;
        const botId = byTs.get(message.ts)?.bot_id;
        byTs.set(message.ts, botId && !message.bot_id ? { ...message, bot_id: botId } : message);
      }
      return {
        raw: [...byTs.values()],
        hasMore: page.hasMore,
        ...(page.hasMore ? { note: "Slack history is truncated; older messages may be absent." } : {}),
      };
    } catch (error) {
      if (allowPersist && !before && slackHistoryRateLimitMessage(error) && deps.core.noteSurfaceHistoryGap)
        await deps.core
          .noteSurfaceHistoryGap(
            channel,
            `Slack rate-limited the initial history pull for ${threadTs ? `thread ${threadTs} in ` : ""}this channel, so messages from before QM joined were not loaded.`,
          )
          .catch((noteError) => swallow("slack: history gap memory note", noteError));
      if (!mirrored.length) throw error;
      swallow("slack: incomplete mirror history fallback", error);
      if (mirrorResult)
        return {
          ...mirrorResult,
          note: [MIRROR_CONTEXT_NOTE, slackHistoryRateLimitMessage(error, deps)].filter(Boolean).join(" "),
        };
      return {
        raw: mirrored,
        hasMore: true,
        note: [MIRROR_CONTEXT_NOTE, slackHistoryRateLimitMessage(error, deps)].filter(Boolean).join(" "),
      };
    }
  };
}
