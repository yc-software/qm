import { errMessage, reportFailure, reportFailureAs, swallowAs } from "../util/errors.ts";
import { safeChunks, safeClip } from "./safe-cut.ts";
import { isExternallyShared, isMpim, type ChannelMeta } from "./identity.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { canonicalScopeId, type ConversationKind, type WornPersona } from "../types.ts";
import { emojiNameOf } from "./emoji-map.ts";
import { blocksWithContext, escapeSlackText } from "./mrkdwn.ts";
import type { CachedMessage, ReadMessagesOpts } from "../surface-cache/types.ts";

export interface SlackReplyArgs {
  channel: string;
  text: string;
  thread_ts?: string;
  reply_broadcast?: false;
  username?: string;
  icon_emoji?: string;
  unfurl_links?: boolean;
  unfurl_media?: boolean;
}

export interface BotIdentityOverride {
  username?: string;
  icon_emoji?: string;
  icon_url?: string;
}

export function botIdentityFromEnv(env: Record<string, string | undefined>): BotIdentityOverride {
  const username = (env.SLACK_BOT_DISPLAY_NAME ?? "").trim();
  const icon_emoji = (env.SLACK_BOT_ICON_EMOJI ?? "").trim();
  return {
    ...(username ? { username } : {}),
    ...(icon_emoji ? { icon_emoji } : {}),
  };
}

const defaultIdentity: { identity: BotIdentityOverride } = { identity: {} };
export function setDefaultBotIdentity(identity: BotIdentityOverride | undefined): void {
  defaultIdentity.identity = identity ?? {};
}

function slackEmojiName(icon: WornPersona["icon"]): string | undefined {
  if (icon?.kind === "custom") return icon.name;
  if (icon?.kind === "emoji") return emojiNameOf(icon.value);
  return undefined;
}

export function botIdentityArgs(
  persona: WornPersona | undefined,
  appPersonaId: string | undefined,
): BotIdentityOverride {
  if (appPersonaId) return {};
  const id = defaultIdentity.identity;
  const username = persona?.name.trim() || id.username;
  if (persona?.icon?.kind === "image") return { ...(username ? { username } : {}), icon_url: persona.icon.url };
  const personaEmoji = slackEmojiName(persona?.icon);
  const icon_emoji = personaEmoji ? `:${personaEmoji}:` : id.icon_emoji;
  return {
    ...(username ? { username } : {}),
    ...(icon_emoji ? { icon_emoji } : {}),
  };
}

export function originContext(opts: {
  persona?: WornPersona;
  appPersonaId: string | undefined;
  chatWebUrl?: string;
  source?: { page: "crons" | "webhooks"; id: string; title?: string };
}): Record<string, unknown> | undefined {
  const base = trimTrailingSlashes(opts.chatWebUrl?.trim() ?? "");
  const linked = (name: string, path: string): string => {
    const label = escapeSlackText(name);
    return base ? `<${base}/${path}|${label}>` : label;
  };
  const origin =
    opts.persona && opts.persona.id !== opts.appPersonaId
      ? [linked(opts.persona.name.trim() || "Persona", `personas/${encodeURIComponent(opts.persona.id)}`)]
      : [];
  const answered = origin.length && opts.source?.page !== "crons";
  const parts = answered ? [`Answered as ${origin.join(" in ")}`] : [];
  if (base && opts.source) {
    const title = escapeSlackText(opts.source.title?.trim() || (opts.source.page === "crons" ? "Cron" : "Webhook"));
    parts.push(`${title} · <${base}/${opts.source.page}/${encodeURIComponent(opts.source.id)}|Settings>`);
  }
  return parts.length ? { type: "mrkdwn", text: parts.join(" · "), verbatim: true } : undefined;
}

export type SurfaceMessageReader = (container: string, opts: ReadMessagesOpts) => Promise<CachedMessage[]>;

export async function personaContinues(
  read: SurfaceMessageReader | undefined,
  at: { channel: string; threadTs?: string; before?: string },
  persona: WornPersona | undefined,
): Promise<boolean> {
  if (!read || !persona) return false;
  const own = { self: true, limit: 1, noFallback: true, ...(at.before ? { before: at.before } : {}) };
  const previous = async (): Promise<CachedMessage | undefined> => {
    const [reply] = await read(at.channel, { ...own, sub: at.threadTs ?? null });
    if (reply || !at.threadTs) return reply;
    return (await read(at.channel, { ...own, at: at.threadTs }))[0];
  };
  const last = await previous().catch(swallowAs("slack: previous persona lookup", undefined));
  const name = botIdentityArgs(persona, undefined).username;
  return name !== undefined && last?.authorName === name;
}

export function slackReplyArgs(
  channel: string,
  text: string,
  threadTs: string | undefined,
  opts: { threadOnly?: boolean; unfurlLinks?: boolean; persona?: WornPersona; appPersonaId: string | undefined },
): SlackReplyArgs {
  return {
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(threadTs && opts.threadOnly ? { reply_broadcast: false as const } : {}),
    ...(opts.unfurlLinks !== undefined ? { unfurl_links: opts.unfurlLinks, unfurl_media: opts.unfurlLinks } : {}),
    ...botIdentityArgs(opts.persona, opts.appPersonaId),
  };
}

export function scopeSurfaceUrl(chatWebUrl: string | undefined, scopeId: string): string | undefined {
  const base = trimTrailingSlashes((chatWebUrl ?? "").trim());
  if (!base || !scopeId) return undefined;
  return `${base}/contexts?scope=${encodeURIComponent(canonicalScopeId(scopeId))}`;
}

export function slackPersonaReplyArgs(
  channel: string,
  text: string,
  replyThreadTs: string | undefined,
  opts: {
    threadOnly?: boolean;
    unfurlLinks?: boolean;
    persona?: WornPersona;
    appPersonaId: string | undefined;
    chatWebUrl?: string;
    footer?: Array<Record<string, unknown>>;
    hideOrigin?: boolean;
  },
): PostMessageArgs {
  const origin =
    opts.persona && !opts.hideOrigin
      ? originContext({ persona: opts.persona, appPersonaId: opts.appPersonaId, chatWebUrl: opts.chatWebUrl })
      : undefined;
  const footer = [...(opts.footer ?? []), ...(origin ? [origin] : [])];
  return {
    ...slackReplyArgs(channel, text, replyThreadTs, opts),
    ...(footer.length ? { blocks: blocksWithContext(text, footer) } : {}),
  };
}

export function channelSurfaceUrl(chatWebUrl: string | undefined, channelId: string): string | undefined {
  return scopeSurfaceUrl(chatWebUrl, `channel:${channelId}`);
}

export function channelWelcomeMessage(surfaceUrl: string | undefined): string {
  if (!surfaceUrl) {
    return "QM here, ready to assist.";
  }
  return `QM here, ready to assist. Access my data and channel settings <${surfaceUrl}|here>.`;
}

export function surfaceHeaderText(facts: { modelName?: string }, projectUrl: string | undefined): string | undefined {
  const model = (facts.modelName ?? "").trim();
  const url = (projectUrl ?? "").trim();
  const modelText = model ? `Using ${model} here.` : "";
  const link = url ? `<${url}|More settings>` : "";
  return [modelText, link].filter(Boolean).join(" ") || undefined;
}

function unwrapSlackLinks(text: string): string {
  return text.replace(/<([^<>|]+)(?:\|[^<>]*)?>/g, "$1");
}

export function headerUpdate(
  existing: { value?: string; creator?: string } | undefined,
  botUserId: string,
  desired: string,
): "set" | "skip" {
  const value = (existing?.value ?? "").trim();
  if (unwrapSlackLinks(value) === unwrapSlackLinks(desired)) return "skip";
  if (!value) return "set";
  return existing?.creator === botUserId ? "set" : "skip";
}

const SURFACE_HEADER_MAX_TRACKED = 1000;

export interface SurfaceHeaderClient {
  chat: {
    postMessage: (args: SlackReplyArgs) => Promise<{ ts?: string }>;
    update: (args: { channel: string; ts: string; text: string }) => Promise<unknown>;
    delete: (args: { channel: string; ts: string }) => Promise<unknown>;
  };
  pins: {
    list: (args: { channel: string }) => Promise<{ items?: PinnedItem[] }>;
    add: (args: { channel: string; timestamp: string }) => Promise<unknown>;
    remove: (args: { channel: string; timestamp: string }) => Promise<unknown>;
  };
  conversations: {
    info: (args: { channel: string }) => Promise<{ channel?: ChannelMeta }>;
    setTopic: (args: { channel: string; topic: string }) => Promise<unknown>;
  };
}

export interface PinnedItem {
  message?: { ts?: string; user?: string; text?: string };
}

export function isSurfaceHeaderMessage(text: string | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  return /^(Using .+ here\.)?\s*(<[^<>|]+\|More settings>)?$/.test(t);
}

export function findHeaderPin(
  items: PinnedItem[] | undefined,
  botUserId: string,
): { ts: string; text: string } | undefined {
  for (const item of items ?? []) {
    const m = item.message;
    if (m?.ts && m.user === botUserId && isSurfaceHeaderMessage(m.text)) return { ts: m.ts, text: m.text ?? "" };
  }
  return undefined;
}

const HEADER_PIN_OFF = "<surface-header-off>";

export function createSurfaceHeaderEnsurer(opts: {
  appPersonaId?: string;
  headerFacts(scope: string): Promise<{ agentLabel?: string; modelName: string }>;
  channelPinEnabled?(scope: string): Promise<boolean>;
  chatWebUrl: string | undefined;
  ids: { botUserId: string };
  maxTracked?: number;
}): (
  client: SurfaceHeaderClient,
  channel: string,
  scopeId: string,
  kind: "dm" | "channel",
  ensureOpts?: { pinNew?: boolean },
) => void {
  const maxTracked = opts.maxTracked ?? SURFACE_HEADER_MAX_TRACKED;
  const settled = new Map<string, string>();
  const inFlight = new Set<string>();
  const requeued = new Map<string, { pinNew?: boolean }>();
  return function ensure(client, channel, scopeId, kind, ensureOpts) {
    if (inFlight.has(channel)) {
      const prior = requeued.get(channel);
      requeued.set(channel, { pinNew: Boolean(prior?.pinNew) || Boolean(ensureOpts?.pinNew) });
      return;
    }
    inFlight.add(channel);
    void (async () => {
      try {
        const desired = surfaceHeaderText(await opts.headerFacts(scopeId), scopeSurfaceUrl(opts.chatWebUrl, scopeId));
        if (!desired) return;
        const enabled = kind === "dm" || ((await opts.channelPinEnabled?.(scopeId)) ?? false);
        const goal = enabled ? desired : HEADER_PIN_OFF;
        if (settled.get(channel) === goal) return;
        const info = (await client.conversations.info({ channel })).channel;
        if (kind === "dm") {
          if (headerUpdate(info?.topic, opts.ids.botUserId, desired) === "set")
            await client.conversations.setTopic({ channel, topic: desired });
        } else {
          if (isExternallyShared(info) || isMpim(info)) return;
          const pinned = findHeaderPin((await client.pins.list({ channel })).items, opts.ids.botUserId);
          if (!enabled) {
            if (pinned) {
              await client.pins.remove({ channel, timestamp: pinned.ts });
              await client.chat.delete({ channel, ts: pinned.ts });
            }
          } else if (pinned) {
            if (unwrapSlackLinks(pinned.text) !== unwrapSlackLinks(desired))
              await client.chat.update({ channel, ts: pinned.ts, text: desired });
          } else if (ensureOpts?.pinNew) {
            const posted = await client.chat.postMessage(
              slackReplyArgs(channel, desired, undefined, { unfurlLinks: false, appPersonaId: opts.appPersonaId }),
            );
            if (posted.ts) await client.pins.add({ channel, timestamp: posted.ts });
          }
        }
        settled.set(channel, goal);
        capMap(settled, maxTracked);
      } catch (err) {
        console.error("[slack] surface header ensure failed:", errMessage(err));
      } finally {
        inFlight.delete(channel);
        const again = requeued.get(channel);
        if (again) {
          requeued.delete(channel);
          ensure(client, channel, scopeId, kind, again);
        }
      }
    })();
  };
}

export async function onBotJoinedChannel(opts: {
  client: {
    chat: { postMessage: (args: SlackReplyArgs) => Promise<unknown> };
    conversations: {
      info: (args: { channel: string }) => Promise<{ channel?: ChannelMeta }>;
    };
  };
  channel: string | undefined;
  joinerUserId: string | undefined;
  botUserId: string;
  chatWebUrl: string | undefined;
  syncDirectory: () => Promise<void>;
  ensureHeader?: (channel: string) => void;
}): Promise<void> {
  const { client, channel, joinerUserId, botUserId, chatWebUrl, syncDirectory, ensureHeader } = opts;
  if (!channel || !joinerUserId || joinerUserId !== botUserId) return;
  const surfaceUrl = channelSurfaceUrl(chatWebUrl, channel);
  try {
    const info = (await client.conversations.info({ channel })).channel;
    if (!isExternallyShared(info)) {
      await client.chat.postMessage(
        slackReplyArgs(channel, channelWelcomeMessage(surfaceUrl), undefined, {
          unfurlLinks: false,
          appPersonaId: undefined,
        }),
      );
      ensureHeader?.(channel);
    }
  } catch (err) {
    reportFailure("slack: channel welcome", err, channel);
  }
  await syncDirectory().catch(reportFailureAs("slack: directory sync after channel join", undefined, channel));
}

export function encodeDeliveryTarget(channel: string, threadTs?: string): string {
  return threadTs ? `${channel}:${threadTs}` : channel;
}

export async function slackUserIdFor(client: any, principalId: string): Promise<string> {
  if (!principalId.includes("@")) return principalId;
  const res = (await client.users.lookupByEmail({ email: principalId })) as { user?: { id?: string } };
  const id = res?.user?.id;
  if (!id) throw new Error(`no Slack member found for ${principalId}`);
  return id;
}

export async function openConversationFor(client: any, principalIds: readonly string[]): Promise<string> {
  const users: string[] = [];
  for (const p of principalIds) users.push(await slackUserIdFor(client, p));
  const opened = (await client.conversations.open({ users: users.join(",") })) as { channel?: { id?: string } };
  const channel = opened?.channel?.id;
  if (!channel) throw new Error("conversations.open returned no channel");
  return channel;
}

export function parseDeliveryTarget(target: string): { channel: string; threadTs?: string } {
  const i = target.indexOf(":");
  if (i < 0) return { channel: target };
  return { channel: target.slice(0, i), threadTs: target.slice(i + 1) };
}

export function deliveryCandidatesFor(
  kind: ConversationKind,
  channel: string,
  replyThreadTs: string | undefined,
  channelName: string | undefined,
): { target: string; label: string }[] | undefined {
  if (kind === "dm") return undefined;
  let wholeLabel = "the whole channel";
  if (kind === "group") wholeLabel = "the group DM";
  else if (channelName) wholeLabel = `#${channelName} (the whole channel)`;
  return [
    { target: encodeDeliveryTarget(channel, replyThreadTs), label: "this thread" },
    { target: encodeDeliveryTarget(channel), label: wholeLabel },
  ];
}

const DELIVERY_MAX_ATTEMPTS = 5;
const DELIVERY_MAX_TRACKED = 1000;
const DELIVERY_GIVEUP_RETRY_MS = 5 * 60_000;

export interface DeliveryTracker {
  givenUp(id: string): boolean;
  posted(id: string): { ackBody?: unknown } | undefined;
  markPosted(id: string, ackBody?: unknown): void;
  recordFailure(id: string): boolean;
  clear(id: string): void;
}

function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

export function createDeliveryTracker(
  opts: { maxAttempts?: number; maxTracked?: number; giveUpRetryMs?: number } = {},
): DeliveryTracker {
  const maxAttempts = opts.maxAttempts ?? DELIVERY_MAX_ATTEMPTS;
  const maxTracked = opts.maxTracked ?? DELIVERY_MAX_TRACKED;
  const giveUpRetryMs = opts.giveUpRetryMs ?? DELIVERY_GIVEUP_RETRY_MS;
  const failures = new Map<string, number>();
  const posted = new Map<string, { ackBody?: unknown }>();

  const dead = new Map<string, number>();
  return {
    givenUp(id) {
      const until = dead.get(id);
      if (until === undefined) return false;
      if (Date.now() < until) return true;
      dead.delete(id);
      console.error(`[slack-plugin] delivery ${id} give-up window expired — retrying delivery`);
      return false;
    },
    posted(id) {
      return posted.get(id);
    },
    markPosted(id, ackBody) {
      posted.set(id, ackBody === undefined ? {} : { ackBody });
      while (posted.size > maxTracked) {
        const oldest = posted.keys().next().value;
        if (oldest === undefined) break;
        posted.delete(oldest);
        failures.delete(oldest);
        dead.set(oldest, Date.now() + giveUpRetryMs);
        capMap(dead, maxTracked);
      }
    },
    recordFailure(id) {
      const count = (failures.get(id) ?? 0) + 1;
      if (count >= maxAttempts) {
        failures.delete(id);
        dead.set(id, Date.now() + giveUpRetryMs);
        capMap(dead, maxTracked);
        return true;
      }
      failures.set(id, count);
      capMap(failures, maxTracked);
      return false;
    },
    clear(id) {
      failures.delete(id);
      posted.delete(id);
      dead.delete(id);
    },
  };
}

export function slackRetryAfterMs(err: unknown): number | undefined {
  const { code, retryAfter } = (err ?? {}) as { code?: unknown; retryAfter?: unknown };
  if (code !== "slack_webapi_rate_limited_error") return undefined;
  const ms = Number(retryAfter) * 1000;
  return Number.isFinite(ms) ? ms : 0;
}

export async function deliverWithRetry(opts: {
  tracker: DeliveryTracker;
  id: string;
  post(): Promise<unknown>;
  ack(body?: unknown): Promise<void>;
  onError(stage: "post" | "ack", err: unknown, gaveUp: boolean): void;
}): Promise<void> {
  const { tracker, id } = opts;
  if (tracker.givenUp(id)) return;
  let postedState = tracker.posted(id);
  if (!postedState) {
    try {
      const ackBody = await opts.post();
      tracker.markPosted(id, ackBody ?? undefined);
      postedState = tracker.posted(id);
    } catch (err) {
      if (slackRetryAfterMs(err) !== undefined) throw err;
      opts.onError("post", err, tracker.recordFailure(id));
      return;
    }
  }
  try {
    await opts.ack(postedState?.ackBody);
    tracker.clear(id);
  } catch (err) {
    opts.onError("ack", err, tracker.recordFailure(id));
  }
}

export interface PostMessageArgs {
  channel: string;
  text?: string;
  thread_ts?: string;
  metadata?: DeliveryMetadata;
  [key: string]: unknown;
}

export interface DeliveryMetadata {
  event_type: string;
  event_payload: Record<string, unknown>;
}

export function deliveryMetadata(idempotencyKey: string): DeliveryMetadata {
  return { event_type: "qm_delivery", event_payload: { idempotency_key: idempotencyKey } };
}
export interface PostVerifyClient {
  chat: { postMessage(args: PostMessageArgs): Promise<unknown> };
  conversations: {
    history(args: {
      channel: string;
      limit: number;
      include_all_metadata: boolean;
      oldest: string;
      inclusive: boolean;
      cursor?: string;
    }): Promise<unknown>;
    replies(args: {
      channel: string;
      ts: string;
      limit: number;
      include_all_metadata: boolean;
      oldest: string;
      inclusive: boolean;
      cursor?: string;
    }): Promise<unknown>;
  };
}

export async function findInConversation<T>(
  readPage: (cursor: string | undefined) => Promise<unknown>,
  pick: (page: unknown) => T | undefined,
): Promise<T | undefined> {
  let cursor: string | undefined;
  do {
    const page = await readPage(cursor);
    const hit = pick(page);
    if (hit !== undefined) return hit;
    cursor =
      (page as { response_metadata?: { next_cursor?: string } }).response_metadata?.next_cursor?.trim() || undefined;
  } while (cursor);
  return undefined;
}

export async function findPostedByKey(
  client: PostVerifyClient,
  args: PostMessageArgs,
  idempotencyKey: string,
  oldest: string,
): Promise<{ ts: string; channel: string } | undefined> {
  const channel = args.channel;
  type Posted = { ts?: string; metadata?: { event_type?: string; event_payload?: { idempotency_key?: string } } };
  const ts = await findInConversation(
    (cursor) => {
      const paging = {
        channel,
        limit: 100,
        include_all_metadata: true,
        oldest,
        inclusive: true,
        ...(cursor ? { cursor } : {}),
      };
      return args.thread_ts
        ? client.conversations.replies({ ...paging, ts: args.thread_ts })
        : client.conversations.history(paging);
    },
    (page) =>
      ((page as { messages?: Posted[] }).messages ?? []).find(
        (m) => m.metadata?.event_type === "qm_delivery" && m.metadata.event_payload?.idempotency_key === idempotencyKey,
      )?.ts,
  );
  return ts ? { ts: String(ts), channel } : undefined;
}

export function recoveryVerifyOldest(createdAt: number | undefined, editRef: string | undefined): string | undefined {
  const bounds: number[] = [];
  if (typeof createdAt === "number") bounds.push(createdAt / 1000 - 60);
  const editRefSec = Number(editRef);
  if (editRef && Number.isFinite(editRefSec)) bounds.push(editRefSec - 5);
  return bounds.length ? String(Math.min(...bounds)) : undefined;
}

export const SLACK_TEXT_LIMIT = 40000;
const SLACK_BLOCK_FALLBACK_LIMIT = 39_000;
export const SLACK_MESSAGE_MAX_BLOCKS = 50;

export const SLACK_POST_SPLIT_LIMIT = 3_800;

export interface PostedPart {
  ts: string | undefined;
  channel: string;
  reused?: boolean;
  text: string;
}

function splitPostKey(idempotencyKey: string, partIndex: number): string {
  return partIndex === 0 ? idempotencyKey : `${idempotencyKey}#p${partIndex + 1}`;
}

export function batchPostMessageArgs(args: PostMessageArgs): PostMessageArgs[] {
  const fullText = typeof args.text === "string" ? args.text : "";
  if (Array.isArray(args.blocks) && args.blocks.length > SLACK_MESSAGE_MAX_BLOCKS) {
    const batches: PostMessageArgs[] = [];
    for (let offset = 0; offset < args.blocks.length; offset += SLACK_MESSAGE_MAX_BLOCKS) {
      const blocks = args.blocks.slice(offset, offset + SLACK_MESSAGE_MAX_BLOCKS);
      const text = blocks
        .filter((block) => block.type === "section" && typeof block.text?.text === "string")
        .map((block) => block.text.text)
        .join("\n");
      batches.push({
        ...args,
        blocks,
        text: text.length > SLACK_BLOCK_FALLBACK_LIMIT ? safeClip(text, SLACK_BLOCK_FALLBACK_LIMIT) : text,
      });
    }
    return batches;
  }
  if (!args.blocks && fullText.length > SLACK_POST_SPLIT_LIMIT) {
    return safeChunks(fullText, SLACK_POST_SPLIT_LIMIT).map((text) => ({ ...args, text }));
  }
  if (args.blocks && fullText.length > SLACK_BLOCK_FALLBACK_LIMIT) {
    return [{ ...args, text: safeClip(fullText, SLACK_BLOCK_FALLBACK_LIMIT) }];
  }
  return [args];
}

interface VerifyOptions {
  attempts?: number;
  verifyFirst?: boolean;
  verifyOldest?: string;
  verifyBestEffort?: boolean;
}

export async function postWithVerify(
  client: PostVerifyClient,
  args: PostMessageArgs,
  idempotencyKey: string,
  opts?: VerifyOptions,
): Promise<{ ts: string | undefined; channel: string; reused?: boolean; parts?: PostedPart[] }> {
  const batched = batchPostMessageArgs(args);
  if (batched.length > 1) {
    const batches = batched;
    const parts: PostedPart[] = [];
    for (const [i, batch] of batches.entries()) {
      const text = batch.text ?? "";
      const res = await postWithVerify(client, batch, splitPostKey(idempotencyKey, i), {
        ...opts,
        verifyFirst: true,
        verifyBestEffort: !opts?.verifyFirst,
      });
      parts.push({
        ts: res.ts,
        channel: res.channel,
        ...(res.reused !== undefined ? { reused: res.reused } : {}),
        text,
      });
    }
    const first = parts[0]!;
    return {
      ts: first.ts,
      channel: first.channel,
      ...(parts.every((p) => p.reused) ? { reused: true } : {}),
      parts,
    };
  }
  return postSingleWithVerify(client, batched[0]!, idempotencyKey, opts);
}

export async function postApprovalWithVerify(
  client: PostVerifyClient,
  args: PostMessageArgs,
  idempotencyKey: string,
  opts?: VerifyOptions,
) {
  if (
    !Array.isArray(args.blocks) ||
    args.blocks.length > SLACK_MESSAGE_MAX_BLOCKS ||
    typeof args.text !== "string" ||
    args.text.length > SLACK_TEXT_LIMIT
  )
    throw new Error("Approval card exceeds Slack's single-message limits");
  return postSingleWithVerify(client, args, idempotencyKey, opts);
}

async function postSingleWithVerify(
  client: PostVerifyClient,
  args: PostMessageArgs,
  idempotencyKey: string,
  opts?: VerifyOptions,
): Promise<{ ts: string | undefined; channel: string; reused?: boolean }> {
  const maxAttempts = opts?.attempts ?? 3;
  const verifyOldest = opts?.verifyOldest ?? String((Date.now() - 5_000) / 1000);
  args.metadata = deliveryMetadata(idempotencyKey);
  if (opts?.verifyFirst) {
    const found = opts.verifyBestEffort
      ? await findPostedByKey(client, args, idempotencyKey, verifyOldest).catch(swallowAs("slack: part verify", null))
      : await findPostedByKey(client, args, idempotencyKey, verifyOldest);
    if (found) return { ...found, reused: true };
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = (await client.chat.postMessage(args)) as { ts?: string; channel?: string };
      return { ts: res.ts === undefined ? undefined : String(res.ts), channel: String(res.channel ?? args.channel) };
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string }).code;
      if (code === "slack_webapi_platform_error" || code === "slack_webapi_rate_limited_error") throw err;
      let found: { ts: string; channel: string } | undefined;
      try {
        found = await findPostedByKey(client, args, idempotencyKey, verifyOldest);
      } catch {
        throw err;
      }
      if (found) return found;
    }
  }
  throw lastErr;
}
