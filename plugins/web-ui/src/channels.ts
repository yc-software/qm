import type { TemplateResult } from "lit";
import { errMessage } from "../../chassis/src/errors";
import { isSharedChatScope } from "../../chassis/src/shared-chat-scope";
import { PERSONAL_BOT, railAvatar, railBots, railPresence, showBotDetails, type RailBot } from "./bot-details";
import { botAvatarTpl, botState, type BotState } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import { contextsState, scopeGlyph, scopeTitle } from "./contexts";
import type { CoreContext, CoreSession } from "./core-bridge";
import { icon } from "./icons";
import { activityOf, rowIndicators } from "./session-list";
import {
  isActiveRow,
  liveThreads,
  loadScopeSessions,
  openSession,
  renderList,
  sessionsState,
  sessionTitle,
  startNewChat,
  visibleSessions,
} from "./sessions";
import { personasState } from "./shell-state";
import { focusedPaneSession, singlePaneScopeId } from "./split";
import { descendantsOf } from "./subagent-activity";

type Member = NonNullable<CoreContext["groupMembers"]>[number];

export interface ChannelBot {
  bot: RailBot;
  state: BotState;
  sessions: CoreSession[];
}

export interface Channel {
  scopeId: string;
  kind: "channel" | "group";
  name: string;
  isPrivate?: boolean;
  members: readonly Member[];
  sessions: CoreSession[];
  work: CoreSession[];
  bots: ChannelBot[];
  sessionCount: number;
  at: number;
}

let openError = "";

function plainName(label: string): string {
  return label.startsWith("#") ? label.slice(1) : label;
}

export function railBotOf(key: string, bots: readonly RailBot[] = railBots()): RailBot {
  return bots.find((bot) => bot.key === key) ?? { key, persona: null, name: "Bot" };
}

export function shownSessions(): CoreSession[] {
  return visibleSessions()
    .filter((root) => !root.archived)
    .flatMap((root) => [
      root,
      ...descendantsOf(sessionsState.list, root.id)
        .map(({ session }) => session)
        .filter((session) => !session.archived),
    ]);
}

export function botsOf(work: readonly CoreSession[], live: ReadonlySet<string>, bots = railBots()): ChannelBot[] {
  const found = new Map<string, ChannelBot>();
  for (const session of work) {
    const key = session.personaId ?? PERSONAL_BOT;
    let entry = found.get(key);
    if (!entry) {
      entry = { bot: railBotOf(key, bots), state: "resting", sessions: [] };
      found.set(key, entry);
    }
    entry.sessions.push(session);
  }
  const rank: Record<BotState, number> = { waiting: 0, working: 1, scheduled: 2, resting: 2 };
  for (const entry of found.values()) entry.state = railPresence(entry.bot, entry.sessions, live);
  return [...found.values()].sort((a, b) => rank[a.state] - rank[b.state] || a.bot.name.localeCompare(b.bot.name));
}

function channelsOf(
  contexts: readonly CoreContext[],
  work: readonly CoreSession[],
  live: ReadonlySet<string>,
): Channel[] {
  const found = new Map<string, Channel>();
  for (const context of contexts) {
    if (context.kind === "personal") continue;
    found.set(context.scopeId, {
      scopeId: context.scopeId,
      kind: context.kind,
      name: plainName(scopeTitle(context.scopeId, context.name)),
      ...(context.isPrivate === undefined ? {} : { isPrivate: context.isPrivate }),
      members: context.groupMembers ?? [],
      sessions: [],
      work: [],
      bots: [],
      sessionCount: context.sessionCount,
      at: context.lastActivityAt ?? 0,
    });
  }
  for (const session of work) {
    if (session.type === "dm") continue;
    let channel = found.get(session.scopeId);
    if (!channel) {
      channel = {
        scopeId: session.scopeId,
        kind: session.type,
        name: isSharedChatScope(session.scopeId)
          ? sessionTitle(session)
          : plainName(scopeTitle(session.scopeId, session.channelName ?? null)),
        members: [],
        sessions: [],
        work: [],
        bots: [],
        sessionCount: 0,
        at: 0,
      };
      found.set(session.scopeId, channel);
    }
    channel.work.push(session);
    if (session.parentSessionId) continue;
    channel.sessions.push(session);
    channel.at = Math.max(channel.at, activityOf(session));
  }
  const bots = railBots();
  for (const channel of found.values()) {
    channel.sessions.sort((a, b) => activityOf(b) - activityOf(a));
    channel.sessionCount = Math.max(channel.sessionCount, channel.sessions.length);
    channel.bots = botsOf(channel.work, live, bots);
  }
  return [...found.values()].sort((a, b) => b.at - a.at);
}

let memo: { key: readonly unknown[]; channels: Channel[] } | null = null;

export function currentChannels(): Channel[] {
  const live = liveThreads();
  const key = [sessionsState.list, contextsState.list, personasState.list, sessionsState.webOnly, [...live].join("|")];
  if (memo && memo.key.every((part, i) => part === key[i])) return memo.channels;
  memo = { key, channels: channelsOf(contextsState.list, shownSessions(), live) };
  return memo.channels;
}

export function channelBotAvatar(entry: Pick<ChannelBot, "bot" | "state">, size: number): TemplateResult {
  const { bot, state } = entry;
  const shown = state === "resting" ? null : state;
  if (bot.persona || bot.key === PERSONAL_BOT) return railAvatar(bot, size, shown);
  return botAvatarTpl({ id: bot.key }, size, shown);
}

export function sessionBotAvatar(session: CoreSession, live: ReadonlySet<string>, size: number): TemplateResult {
  const mark = rowIndicators(session, live);
  const state = botState(mark.working, mark.awaiting, false);
  return channelBotAvatar({ bot: railBotOf(session.personaId ?? PERSONAL_BOT), state }, size);
}

export function channelGlyph(channel: Pick<Channel, "scopeId" | "name">, size: number): TemplateResult {
  return icon(scopeGlyph(channel.scopeId, channel.name), size);
}

export function activeChannel(channels: readonly Channel[]): Channel | undefined {
  const opening = sessionsState.openingKey;
  const session =
    (opening && sessionsState.list.find((row) => row.id === opening)) ||
    focusedPaneSession() ||
    sessionsState.list.find((row) => !row.archived && isActiveRow(row));
  const scope = session ? session.type !== "dm" && session.scopeId : singlePaneScopeId();
  return scope ? channels.find((channel) => channel.scopeId === scope) : undefined;
}

export function channelOpenError(): string {
  return openError;
}

export async function openChannel(channel: Channel): Promise<void> {
  openError = "";
  showBotDetails(true);
  let latest: CoreSession | undefined = channel.sessions[0];
  if (!latest && channel.sessionCount) {
    try {
      await loadScopeSessions(channel.scopeId);
    } catch (error) {
      reportHandledError("web:open_channel", error);
      openError = errMessage(error, `Couldn't load the sessions in ${channel.name}.`);
      renderList();
      return;
    }
    latest = currentChannels().find((candidate) => candidate.scopeId === channel.scopeId)?.sessions[0];
  }
  if (latest) await openSession(latest);
  else startNewChat(channel.scopeId, channel.name);
}
