import { escapeSlackText } from "./mrkdwn.ts";
import { isOwnStatusCard, writtenByAny } from "./message-gating.ts";
import { slackMessageToIngestEvent } from "./mirror.ts";
import { SHARED_SLACK_HISTORY_LIMIT, slackHistoryRateLimitMessage } from "./history-rate-limit.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { CachedMessage, HistoryFill } from "../surface-cache/types.ts";
import { isAllInternalRoom, type BotIdentity, type Directory } from "./directory.ts";
import type { SlackHistoryMessage } from "./payloads.ts";
import { parseMessageList } from "./payloads.ts";
import { swallow } from "../util/errors.ts";
import { createKeyedQueue } from "../util/async.ts";

interface SlackHistoryPage {
  raw: SlackHistoryMessage[];
  hasMore: boolean;
  expansionFailures?: number;
  truncatedExpansions?: number;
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

const MIRROR_CONTEXT_NOTE =
  "Context comes from stored Slack events. Earlier messages, missed events, reactions, and attachment details may be absent; this is not a complete Slack history.";

export function createSlackHistoryReader(deps: {
  core: SlackCoreClient;
  ids: BotIdentity;
  siblings?(): BotIdentity[];
  directory: Pick<Directory, "getChannelInfo" | "allInternalRosters" | "isAllInternalRoom">;
  externalParticipantsEnabled(): Promise<boolean>;
  externalAccess?: boolean;
  managed?: boolean;
  historyLimit?: number;
  setupUrl?: string;
  historyClient?: { conversations: { history(args: any): Promise<unknown>; replies(args: any): Promise<unknown> } };
}): SlackHistoryReader & { refill(client: any, channel: string): Promise<SlackHistoryPage> } {
  const limit = deps.managed ? SHARED_SLACK_HISTORY_LIMIT : (deps.historyLimit ?? 200);
  async function slackPage(
    client: any,
    channel: string,
    threadTs: string | undefined,
    bounds: { before?: string | undefined; after?: string | undefined },
  ): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean }> {
    const historyClient = deps.historyClient ?? client;
    const paging = {
      channel,
      limit,
      ...(bounds.before ? { latest: bounds.before, inclusive: false } : {}),
      ...(bounds.after ? { oldest: bounds.after, inclusive: false } : {}),
    };
    const page = parseMessageList(
      threadTs
        ? await historyClient.conversations.replies({ ...paging, ts: threadTs })
        : await historyClient.conversations.history(paging),
    );
    return {
      hasMore: page.hasMore,
      messages: page.messages.filter((m) => !isOwnStatusCard(m, deps.ids.botUserId, deps.ids.ownBotId)),
    };
  }
  async function liveHistory(
    client: any,
    channel: string,
    threadTs?: string,
    before?: string,
    expandThreads = false,
  ): Promise<SlackHistoryPage> {
    const page = await slackPage(client, channel, threadTs, { before });
    const raw = threadTs ? page.messages : page.messages.slice().reverse();
    if (!threadTs && expandThreads) {
      const parents = raw.filter((m) => m.ts && Number(m.reply_count) > 0).slice(-5);
      const expanded = await Promise.all(
        parents.map(async (m) => {
          try {
            return { page: await slackPage(client, channel, m.ts, {}), failed: false };
          } catch {
            return { page: { messages: [] as SlackHistoryMessage[], hasMore: false }, failed: true };
          }
        }),
      );
      const byTs = new Map<string, SlackHistoryMessage>();
      for (const m of [...raw, ...expanded.flatMap((result) => result.page.messages)]) if (m.ts) byTs.set(m.ts, m);
      return {
        raw: [...byTs.values()],
        hasMore: page.hasMore,
        expansionFailures: expanded.filter((result) => result.failed).length,
        truncatedExpansions: expanded.filter((result) => result.page.hasMore).length,
      };
    }
    return { raw, hasMore: page.hasMore };
  }

  async function mirrorHistory(
    channel: string,
    threadTs?: string,
    before?: string,
    expandThreads = false,
    pageLimit = 200,
  ): Promise<{ rows: CachedMessage[]; hasMore: boolean; truncatedExpansions?: number }> {
    const read = deps.core.readSurfaceMessages!;
    const options = { limit: pageLimit + 1, noFallback: true, ...(before ? { before } : {}) };
    if (threadTs) {
      const [parents, replies] = await Promise.all([
        read(channel, { at: threadTs, noFallback: true, ...(before ? { before } : {}) }),
        read(channel, { ...options, sub: threadTs, oldestFirst: true }),
      ]);
      const rows = [...parents, ...replies];
      return { rows: rows.slice(0, pageLimit), hasMore: rows.length > pageLimit };
    }
    const rootPage = await read(channel, { ...options, channelHistory: true });
    const roots = rootPage.slice(-pageLimit);
    const hasMore = rootPage.length > pageLimit;
    if (!expandThreads) return { rows: roots, hasMore };
    const parents = roots.filter((m) => (m.replyCount ?? 0) > 0).slice(-5);
    const expanded = await Promise.all(parents.map((m) => mirrorHistory(channel, m.ts, undefined, false, pageLimit)));
    return {
      rows: [...new Map([...roots, ...expanded.flatMap((page) => page.rows)].map((m) => [m.ts, m])).values()],
      hasMore,
      truncatedExpansions: expanded.filter((page) => page.hasMore).length,
    };
  }

  async function canPersistChannel(client: any, channel: string): Promise<boolean> {
    if (await deps.externalParticipantsEnabled()) return true;
    try {
      return await isAllInternalRoom(deps.directory, client, channel, { authz: "history-mirror" });
    } catch (error) {
      swallow("slack: history room gate", error);
      return false;
    }
  }

  async function remember(channel: string, messages: SlackHistoryMessage[], fill?: HistoryFill): Promise<void> {
    if ((!messages.length && !fill) || !deps.core.rememberSurfaceHistory) return;
    await deps.core
      .rememberSurfaceHistory(
        messages
          .filter((m) => m.ts)
          .map((m) =>
            slackMessageToIngestEvent({ ...m, channel }, deps.ids, { handled: true, siblings: deps.siblings?.() }),
          ),
        fill,
      )
      .catch((error) => swallow("slack: history mirror ingest", error));
  }

  function edgeTs(messages: SlackHistoryMessage[], newer: boolean): string | undefined {
    return messages.reduce<string | undefined>(
      (edge, m) => (m.ts && (!edge || Number(m.ts) > Number(edge) === newer) ? m.ts : edge),
      undefined,
    );
  }

  async function fill(
    client: any,
    channel: string,
    threadTs: string | undefined,
    before: string | undefined,
    prior: HistoryFill | null,
    persist: boolean,
    refill: boolean,
  ): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean; error?: unknown }> {
    if (!threadTs) {
      const page = await slackPage(client, channel, undefined, { before });
      const boundaryTs = edgeTs(page.messages, false);
      if (persist)
        await remember(channel, page.messages, {
          container: channel,
          ...(boundaryTs ? { boundaryTs } : {}),
          complete: !page.hasMore,
          ...(before ? { from: before } : {}),
          ...(refill ? { resetThreads: true } : {}),
        });
      return page;
    }
    const messages: SlackHistoryMessage[] = [];
    let after = prior && !prior.complete ? prior.boundaryTs : undefined;
    for (;;) {
      let page: Awaited<ReturnType<typeof slackPage>>;
      try {
        page = await slackPage(client, channel, threadTs, { after });
      } catch (error) {
        if (!messages.length) throw error;
        return { messages, hasMore: true, error };
      }
      messages.push(...page.messages);
      const boundaryTs = edgeTs(page.messages, true) ?? after;
      if (persist)
        await remember(channel, page.messages, {
          container: channel,
          thread: threadTs,
          ...(boundaryTs ? { boundaryTs } : {}),
          complete: !page.hasMore,
          ...(after ? { from: after } : {}),
        });
      if (!page.hasMore || !boundaryTs || boundaryTs === after) return { messages, hasMore: page.hasMore };
      after = boundaryTs;
    }
  }

  function noteThrottle(error: unknown): void {
    const seconds = Number((error as { retryAfter?: unknown } | undefined)?.retryAfter);
    if (slackHistoryRateLimitMessage(error) && seconds > 0) throttledUntil = Date.now() + seconds * 1000;
  }

  async function storedHistory(
    client: any,
    channel: string,
    threadTs: string | undefined,
    before: string | undefined,
    expandThreads: boolean | undefined,
    refill: boolean,
  ): Promise<SlackHistoryPage> {
    const prior =
      refill || !deps.core.surfaceHistoryFill
        ? null
        : await deps.core.surfaceHistoryFill(channel, threadTs).catch((error) => {
            swallow("slack: history fill read", error);
            return null;
          });
    const boundary = Number(prior?.boundaryTs);
    const covered =
      prior !== null &&
      (prior.complete ||
        (threadTs
          ? before !== undefined && Number(before) <= boundary
          : !before || (prior.boundaryTs !== undefined && Number(before) > boundary)));
    let mirrored: SlackHistoryMessage[] = [];
    let truncatedExpansions: number | undefined;
    const deleted = new Set<string>();
    if (deps.core.readSurfaceMessages) {
      try {
        const mirrorPage = await mirrorHistory(channel, threadTs, before, expandThreads);
        const rows = mirrorPage.rows;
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
        truncatedExpansions = mirrorPage.truncatedExpansions;
        if (covered)
          return {
            raw: prior.complete || threadTs ? mirrored : mirrored.filter((m) => !m.ts || Number(m.ts) >= boundary),
            hasMore: mirrorPage.hasMore || !prior.complete,
            ...(truncatedExpansions !== undefined ? { truncatedExpansions } : {}),
            note: MIRROR_CONTEXT_NOTE,
          };
      } catch (error) {
        swallow("slack: mirror context read", error);
      }
    }
    const allowPersist = await canPersistChannel(client, channel);
    let filled: Awaited<ReturnType<typeof fill>>;
    try {
      if (throttledUntil > Date.now())
        throw Object.assign(new Error("Slack history reads are rate limited"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: Math.ceil((throttledUntil - Date.now()) / 1000),
        });
      filled = await fill(client, channel, threadTs, before, prior, allowPersist, refill);
    } catch (error) {
      noteThrottle(error);
      if (!mirrored.length) throw error;
      swallow("slack: incomplete mirror history fallback", error);
      return {
        raw: mirrored,
        hasMore: true,
        ...(truncatedExpansions !== undefined ? { truncatedExpansions } : {}),
        note: [MIRROR_CONTEXT_NOTE, slackHistoryRateLimitMessage(error, deps)].filter(Boolean).join(" "),
      };
    }
    if (filled.error) {
      noteThrottle(filled.error);
      swallow("slack: partial thread history fill", filled.error);
    }
    if (allowPersist && deps.core.readSurfaceMessages && filled.messages.length) {
      const stored = await deps.core.readSurfaceMessages(channel, {
        timestamps: filled.messages.flatMap((m) => (m.ts ? [m.ts] : [])),
        limit: 500,
        includeDeleted: true,
        noFallback: true,
      });
      for (const row of stored) if (row.deleted) deleted.add(row.ts);
    }
    const byTs = new Map<string, SlackHistoryMessage>();
    for (const message of [...mirrored, ...filled.messages])
      if (message.ts && !deleted.has(message.ts) && (!before || message.ts < before)) byTs.set(message.ts, message);
    let note = filled.hasMore ? "Slack history is truncated; older messages may be absent." : undefined;
    if (filled.error)
      note = [MIRROR_CONTEXT_NOTE, slackHistoryRateLimitMessage(filled.error, deps)].filter(Boolean).join(" ");
    return { raw: [...byTs.values()], hasMore: filled.hasMore, ...(note ? { note } : {}) };
  }

  let throttledUntil = 0;
  const fills = createKeyedQueue<string>();
  const stored = (client: any, channel: string, threadTs?: string, before?: string, expand?: boolean, refill = false) =>
    fills(`${channel}:${threadTs ?? ""}`, () => storedHistory(client, channel, threadTs, before, expand, refill));
  const read: SlackHistoryReader = async (client, channel, threadTs, before, expandThreads, live) => {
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
    return stored(client, channel, threadTs, before, expandThreads);
  };
  return Object.assign(read, {
    refill: (client: any, channel: string) => stored(client, channel, undefined, undefined, false, true),
  });
}
