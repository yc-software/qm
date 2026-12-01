import { isBotAuthored, isOwnSlackMessage, isOwnStatusCard } from "./message-gating.ts";
import { swallow } from "../util/errors.ts";
import { decodeSlackEntities, isGroupMembershipMessage, mentionsBot } from "./lib.ts";
import { mentionedUserIds } from "./mrkdwn.ts";
import { slackMessageContent } from "./message-content.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { IngestEvent } from "../surface-cache/surface-cache.ts";
import { isAllInternalRoom, type BotIdentity, type Directory } from "./directory.ts";
import { botIdentityArgs } from "./delivery.ts";
import { slackBotName, slackCustomBotName, type SlackMessageEvent } from "./payloads.ts";
import { MAX_NAME_LOOKUPS } from "./conversation-view.ts";

export interface Mirror {
  mirrorMessageEvent(
    m: Partial<SlackMessageEvent>,
    client: any,
    opts?: {
      partial?: boolean;
      editedAt?: number;
      handled?: boolean;
      containerName?: string;
      kind?: "channel" | "dm" | "group";
    },
  ): Promise<void>;
  mirrorDeletionEvent(
    client: any,
    event: { container: string; ts: string; sub?: string; self?: boolean },
    kind: "channel" | "dm" | "group",
  ): Promise<void>;
}

export function slackMessageToIngestEvent(
  m: Partial<SlackMessageEvent>,
  ids: BotIdentity,
  opts: {
    partial?: boolean;
    editedAt?: number;
    handled?: boolean;
    containerName?: string;
    kind?: "channel" | "dm" | "group";
  } = {},
): IngestEvent {
  const content = slackMessageContent(m);
  const self = isOwnSlackMessage(m, ids.botUserId, ids.ownBotId);
  const authorName = self ? slackCustomBotName(m, botIdentityArgs().username) : slackBotName(m);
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
    ...(self ? { self: true, handled: true } : {}),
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
    ...(mentionsBot(String(m.text ?? ""), ids.botUserId) ? { mentionsSelf: true } : {}),
    ...((opts.editedAt ?? Number(m.edited?.ts) * 1000) > 0
      ? { editedAt: Math.round(opts.editedAt ?? Number(m.edited?.ts) * 1000) }
      : {}),
    ...(opts.handled ? { handled: true } : {}),
    ...(opts.containerName ? { containerName: opts.containerName } : {}),
    ...(opts.kind ? { kind: opts.kind } : {}),
  };
}

export function createMirror(deps: {
  account: string;
  core: SlackCoreClient;
  ids: BotIdentity;
  directory: Directory;
  externalParticipantsEnabled(): Promise<boolean>;
}): Mirror {
  const { account, core, ids, directory, externalParticipantsEnabled } = deps;

  async function canMirrorRoom(client: any, container: string, kind: "channel" | "dm" | "group"): Promise<boolean> {
    if (await externalParticipantsEnabled()) return true;
    return isAllInternalRoom(directory, client, container, {
      skipInfo: kind === "group",
      authz: "ambient-work",
    });
  }

  async function pushSurfaceEvents(events: IngestEvent[]): Promise<void> {
    if (!events.length) return;
    const source =
      ids.ownTeamId && ids.botUserId ? { account, workspace: ids.ownTeamId, assistant: ids.botUserId } : undefined;
    await core.ingestSurfaceEvents(source ? events.map((e) => ({ ...e, source })) : events, {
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
      containerName?: string;
      kind?: "channel" | "dm" | "group";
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
      if (!(await canMirrorRoom(client, container, kind))) return;
    } catch (err) {
      if (isGroupMembershipMessage(m)) {
        swallow("slack: group membership mirror room gate", err);
        return;
      }
      throw err;
    }
    const event = slackMessageToIngestEvent(m, ids, { ...opts, kind });
    const mentions = await resolveMentionNames(client, event.text ?? "");
    await pushSurfaceEvents([Object.keys(mentions).length ? { ...event, mentions } : event]);
  }

  async function mirrorDeletionEvent(
    client: any,
    event: { container: string; ts: string; sub?: string; self?: boolean },
    kind: "channel" | "dm" | "group",
  ): Promise<void> {
    if (!(await canMirrorRoom(client, event.container, kind))) return;
    await pushSurfaceEvents([{ ...event, deleted: true }]);
  }

  return { mirrorMessageEvent, mirrorDeletionEvent };
}
