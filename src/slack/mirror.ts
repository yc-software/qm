import { isBotAuthored, isOwnSlackMessage, isOwnStatusCard, mentionsAny, writtenByAny } from "./message-gating.ts";
import { swallow } from "../util/errors.ts";
import { decodeSlackEntities, mentionsBot } from "./lib.ts";
import { mentionedUserIds } from "./mrkdwn.ts";
import { slackMessageContent } from "./message-content.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { IngestEvent } from "../surface-cache/surface-cache.ts";
import type { BotIdentity, Directory } from "./directory.ts";
import { botIdentityArgs } from "./delivery.ts";
import { slackBotName, slackCustomBotName, type SlackMessageEvent } from "./payloads.ts";
import { MAX_NAME_LOOKUPS } from "./conversation-view.ts";

export interface Mirror {
  pushSurfaceEvents(events: IngestEvent[]): Promise<void>;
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
  personaApp?: boolean;
  siblings?(): BotIdentity[];
  externalParticipantsEnabled(): Promise<boolean>;
}): Mirror {
  const { account, core, ids, directory, externalParticipantsEnabled } = deps;
  const ambientRoomGate = new Map<string, { allowed: boolean; at: number }>();

  async function pushSurfaceEvents(events: IngestEvent[]): Promise<void> {
    if (!events.length) return;
    const source =
      ids.ownTeamId && ids.botUserId ? { account, workspace: ids.ownTeamId, assistant: ids.botUserId } : undefined;
    if (!deps.personaApp)
      return core.ingestSurfaceEvents(source ? events.map((e) => ({ ...e, source })) : events, {
        name: ids.botHandle,
        mentionId: ids.botUserId,
      });
    const rooms = [...new Set(events.map((e) => e.container))];
    const holders = await Promise.all(rooms.map((room) => core.conversationAccount?.(room)));
    const free = new Set(rooms.filter((_, i) => !holders[i] || holders[i] === account));
    await core.ingestSurfaceEvents(events.map((e) => (source && free.has(e.container) ? { ...e, source } : e)));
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
    if (!(await externalParticipantsEnabled())) {
      let gate = ambientRoomGate.get(container);
      if (!gate || Date.now() - gate.at > 5_000) {
        const info = kind === "group" ? undefined : await directory.getChannelInfo(client, container);
        if (kind !== "group" && !info) throw new Error("Slack mirror room lookup unavailable");
        const rosters = await directory.allInternalRosters(client, [{ id: container, ...(info ? { info } : {}) }], {
          plural: "ambient rooms",
          authz: "ambient-work",
          item: "room",
          requireComplete: true,
        });
        gate = { allowed: rosters.has(container), at: Date.now() };
        ambientRoomGate.set(container, gate);
      }
      if (!gate.allowed) return;
    }
    const siblings = deps.siblings?.() ?? [];
    const event = {
      ...slackMessageToIngestEvent(m, ids, { ...opts, kind }),
      ...(writtenByAny(siblings, m) ? { self: true, handled: true } : {}),
      ...(mentionsAny(siblings, String(m.text ?? "")) ? { mentionsSelf: true } : {}),
    };
    const mentions = await resolveMentionNames(client, event.text ?? "");
    await pushSurfaceEvents([Object.keys(mentions).length ? { ...event, mentions } : event]);
  }

  return { pushSurfaceEvents, mirrorMessageEvent };
}
