import { isBotAuthored, isOwnStatusCard, mentionsAny, writtenByAny } from "./message-gating.ts";
import { swallow } from "../util/errors.ts";
import { decodeSlackEntities, isGroupMembershipMessage } from "./lib.ts";
import { mentionedUserIds } from "./mrkdwn.ts";
import { slackMessageContent } from "./message-content.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { IngestEvent } from "../surface-cache/surface-cache.ts";
import type { BotIdentity, Directory } from "./directory.ts";
import { botIdentityArgs } from "./delivery.ts";
import { slackBotName, slackCustomBotName, type SlackMessageEvent } from "./payloads.ts";
import { MAX_NAME_LOOKUPS } from "./conversation-view.ts";
import type { ConversationKind } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";

export interface Mirror {
  mirrorMessageEvent(
    m: Partial<SlackMessageEvent>,
    client: any,
    opts?: {
      partial?: boolean;
      editedAt?: number;
      handled?: boolean;
      ambientClaimed?: boolean;
      containerName?: string;
      kind?: ConversationKind;
    },
  ): Promise<void>;
  mirrorDeletionEvent(
    client: any,
    event: { container: string; ts: string; sub?: string; self?: boolean },
  ): Promise<void>;
  present(client: any, container: string, left?: string): Promise<void>;
}

export function slackMessageToIngestEvent(
  m: Partial<SlackMessageEvent>,
  ids: BotIdentity,
  opts: {
    partial?: boolean;
    editedAt?: number;
    handled?: boolean;
    ambientClaimed?: boolean;
    containerName?: string;
    kind?: ConversationKind;
    siblings?: readonly BotIdentity[];
  } = {},
): IngestEvent {
  const content = slackMessageContent(m);
  const ours = [ids, ...(opts.siblings ?? [])];
  const self = writtenByAny([ids], m);
  const authorName = self ? slackCustomBotName(m, botIdentityArgs(undefined, undefined).username) : slackBotName(m);
  return {
    container: m.channel!,
    ts: m.ts!,
    ...(m.subtype !== undefined || !opts.partial
      ? { subtype: m.subtype ?? "", broadcast: m.subtype === "thread_broadcast" }
      : {}),
    ...(m.subtype === "tombstone" ? { deleted: true } : {}),
    ...(m.thread_ts !== undefined || !opts.partial
      ? { sub: m.thread_ts && m.thread_ts !== m.ts ? String(m.thread_ts) : null }
      : {}),
    ...(m.bot_id ? { botId: String(m.bot_id) } : {}),
    ...(m.user ? { authorId: String(m.user) } : {}),
    ...(authorName ? { authorName } : {}),
    text: decodeSlackEntities(content.text),
    raw: { ...m } as Record<string, unknown>,
    ...(writtenByAny(ours, m) ? { self: true, handled: true } : {}),
    files: content.files
      .filter((file) => file.id)
      .map((file) => ({
        fileId: file.id!,
        name: file.name,
        ...(file.title !== undefined ? { title: file.title } : {}),
        ...(file.size !== undefined ? { size: file.size } : {}),
        mimetype: file.mimetype,
      })),
    ...(isBotAuthored(m) ? { bot: true } : {}),
    ...(mentionsAny(ours, String(m.text ?? "")) ? { mentionsSelf: true } : {}),
    ...((opts.editedAt ?? Number(m.edited?.ts) * 1000) > 0
      ? { editedAt: Math.round(opts.editedAt ?? Number(m.edited?.ts) * 1000) }
      : {}),
    ...(opts.handled ? { handled: true } : {}),
    ...(opts.ambientClaimed ? { ambientClaimed: true } : {}),
    ...(opts.containerName ? { containerName: opts.containerName } : {}),
    ...(opts.kind ? { kind: opts.kind } : {}),
  };
}

export function createMirror(deps: {
  tenant: Tenant;
  account: string;
  core: SlackCoreClient;
  ids: BotIdentity;
  directory: Directory;
  siblings?(): BotIdentity[];
  externalParticipantsEnabled(): Promise<boolean>;
}): Mirror {
  const { account, core, ids, directory, externalParticipantsEnabled } = deps;

  async function canMirrorRoom(client: any, container: string): Promise<boolean> {
    if (await externalParticipantsEnabled()) return true;
    return directory.isAllInternalRoom(client, container, { authz: "ambient-work" });
  }

  const sourceOf = () =>
    ids.ownTeamId && ids.botUserId ? { account, workspace: ids.ownTeamId, assistant: ids.botUserId } : undefined;

  async function pushSurfaceEvents(events: IngestEvent[], partial?: boolean): Promise<void> {
    if (!events.length) return;
    const source = sourceOf();
    await core.ingestSurfaceEvents(source ? events.map((e) => ({ ...e, source })) : events, {
      tenant: deps.tenant,
      partial,
      name: ids.botHandle,
      mentionId: ids.botUserId,
    });
  }

  async function resolveMentionNames(client: any, text: string): Promise<Record<string, string>> {
    const mentionIds = new Set(mentionedUserIds(text));
    const names = new Map<string, string>();
    await Promise.all(
      [...mentionIds].slice(0, MAX_NAME_LOOKUPS).map(async (id) => {
        try {
          const dn = (await directory.classifyUserCached(client, id)).actor.displayName;
          if (dn) names.set(id, dn);
        } catch (e) {
          swallow("slack: mention users.info", e);
        }
      }),
    );
    return Object.fromEntries(names);
  }

  async function mirrorMessageEvent(
    m: Partial<SlackMessageEvent>,
    client: any,
    opts: {
      partial?: boolean;
      editedAt?: number;
      handled?: boolean;
      ambientClaimed?: boolean;
      containerName?: string;
      kind?: ConversationKind;
    } = {},
  ): Promise<void> {
    if (isOwnStatusCard(m, ids.botUserId, ids.ownBotId)) return;
    const container = m.channel;
    const ts = m.ts;
    if (!container || !ts) return;
    const type = m.channel_type;
    if (!opts.kind && type !== "channel" && type !== "group" && type !== "mpim") return;
    const kind = opts.kind ?? (type === "mpim" ? "group" : "channel");
    try {
      if (!(await canMirrorRoom(client, container))) return;
    } catch (err) {
      if (isGroupMembershipMessage(m)) {
        swallow("slack: group membership mirror room gate", err);
        return;
      }
      throw err;
    }
    const event = slackMessageToIngestEvent(m, ids, { ...opts, kind, siblings: deps.siblings?.() });
    const mentions = await resolveMentionNames(client, event.text ?? "");
    await pushSurfaceEvents([Object.keys(mentions).length ? { ...event, mentions } : event], opts.partial);
  }

  async function mirrorDeletionEvent(
    client: any,
    event: { container: string; ts: string; sub?: string; self?: boolean },
  ): Promise<void> {
    const existing = core.readSurfaceMessages
      ? await core.readSurfaceMessages(event.container, { at: event.ts, limit: 1 })
      : [];
    if (existing.length || (await canMirrorRoom(client, event.container))) {
      await pushSurfaceEvents([{ ...event, deleted: true }]);
    }
  }

  async function present(client: any, container: string, left?: string): Promise<void> {
    const source = sourceOf();
    if (source && (await canMirrorRoom(client, container))) await core.holdRoom?.(container, source, left);
  }

  return { mirrorMessageEvent, mirrorDeletionEvent, present };
}
