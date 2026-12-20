import type { TemplateResult } from "lit";
import { SHARED_BOT } from "../../chassis/src/main-chat";
import { isSharedChatScope } from "../../chassis/src/shared-chat-scope";
import {
  asksViewer,
  botKeyIn,
  botsOf,
  PERSONAL_BOT,
  railAvatar,
  railBotOf,
  railBots,
  showBotDetails,
  type BotWork,
} from "./bot-details";
import { botAvatarTpl, botState } from "./bot-presence";
import { contextsState, scopeGlyph, scopeTitle } from "./contexts";
import type { CoreContext, CoreSession } from "./core-bridge";
import { icon } from "./icons";
import { activityOf, groupProjectSessions, recentProjectSeeds, rowIndicators } from "./session-list";
import {
  isActiveRow,
  liveThreads,
  loadScopeSessions,
  openNewChat,
  openSession,
  sessionsState,
  sessionTitle,
  shownSessions,
  startNewChat,
} from "./sessions";
import { chatRoom } from "./members";
import { appState, personasState } from "./shell-state";
import { samePrincipal } from "./speaker-layout";
import { syncUrlFromState, switchView } from "./shell";
import { focusedPaneSession, openTimelineInCanvas, singlePaneScopeId, timelinePaneScope } from "./split";
import { beginNavigation, endNavigation } from "./url-history";

type Member = NonNullable<CoreContext["groupMembers"]>[number];

export interface Channel {
  scopeId: string;
  kind: "channel" | "group";
  name: string;
  isPrivate?: boolean;
  members: readonly Member[];
  sessions: CoreSession[];
  work: CoreSession[];
  bots: BotWork[];
  listed: boolean;
  at: number;
}

function plainName(label: string): string {
  return label.startsWith("#") ? label.slice(1) : label;
}

function channelsOf(
  contexts: readonly CoreContext[],
  work: readonly CoreSession[],
  live: ReadonlySet<string>,
): Channel[] {
  const shared = work.filter((session) => session.type !== "dm");
  const found = new Map<string, Channel>();
  const add = (scopeId: string, kind: Channel["kind"], name: string, sessions: CoreSession[]): void => {
    const known = found.get(scopeId);
    if (known) known.sessions.push(...sessions);
    else found.set(scopeId, { scopeId, kind, name, members: [], sessions, work: [], bots: [], listed: true, at: 0 });
  };
  const seeds = recentProjectSeeds(contexts).filter((seed) => seed.kind !== "personal");
  const roots = shared.filter((session) => !session.parentSessionId);
  for (const item of groupProjectSessions(roots, seeds)) {
    if (item.kind === "project" && item.groupKind !== "personal" && item.groupKind !== "persona")
      add(item.scopeId, item.groupKind, plainName(scopeTitle(item.scopeId, item.name)), item.sessions);
    else if (item.kind === "session") {
      const { scopeId, type, channelName } = item.session;
      const name = isSharedChatScope(scopeId) ? sessionTitle(item.session) : scopeTitle(scopeId, channelName ?? null);
      if (type !== "dm") add(scopeId, type, plainName(name), [item.session]);
    }
  }
  for (const context of contexts) {
    if (context.kind === "personal") continue;
    if (!found.has(context.scopeId))
      add(context.scopeId, context.kind, plainName(scopeTitle(context.scopeId, context.name)), []);
    const channel = found.get(context.scopeId)!;
    if (context.isPrivate !== undefined) channel.isPrivate = context.isPrivate;
    channel.members = context.groupMembers ?? [];
    channel.listed = channel.sessions.length > 0 || (!sessionsState.webOnly && context.sessionCount > 0);
    channel.at = context.lastActivityAt ?? 0;
  }
  for (const session of shared) found.get(session.scopeId)?.work.push(session);
  for (const channel of found.values()) {
    channel.at = Math.max(channel.at, ...channel.sessions.map(activityOf));
    channel.bots = botsOf(channel.work, live);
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

export function channelOf(session: CoreSession | undefined, openScope: string | null): Channel | undefined {
  const scope = session ? session.type !== "dm" && session.scopeId : openScope;
  return scope ? currentChannels().find((channel) => channel.scopeId === scope) : undefined;
}

export function activeChannel(): Channel | undefined {
  const timeline = timelinePaneScope();
  if (timeline) return currentChannels().find((channel) => channel.scopeId === timeline);
  const opening = sessionsState.openingKey;
  const session =
    (opening && sessionsState.list.find((row) => row.id === opening)) ||
    focusedPaneSession() ||
    sessionsState.list.find((row) => !row.archived && isActiveRow(row));
  return channelOf(session, singlePaneScopeId());
}

export function channelBotAvatar(entry: Pick<BotWork, "bot" | "state">, size: number): TemplateResult {
  const { bot, state } = entry;
  const shown = state === "resting" ? null : state;
  const unseen = !bot.persona && bot.key !== PERSONAL_BOT && bot.key !== SHARED_BOT;
  return unseen ? botAvatarTpl({ id: bot.key }, size, shown) : railAvatar(bot, size, shown);
}

export function sessionBotAvatar(session: CoreSession, live: ReadonlySet<string>, size: number): TemplateResult {
  const mark = rowIndicators(session, live);
  const state = botState(mark.working, mark.awaiting && asksViewer(session), false);
  return channelBotAvatar({ bot: railBotOf(botKeyIn(session)), state }, size);
}

export function channelGlyph(channel: Pick<Channel, "scopeId" | "name">, size: number): TemplateResult {
  return icon(scopeGlyph(channel.scopeId, channel.name), size);
}

export const startsSessions = (channel: Pick<Channel, "scopeId">): boolean => !isSharedChatScope(channel.scopeId);

type Titled = Pick<Channel, "scopeId" | "kind" | "name" | "members" | "sessions">;

export function channelOthers(channel: Titled): readonly Member[] {
  if (channel.kind !== "group") return [];
  const viewer = appState.me?.user;
  const room = chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null);
  return (room?.members ?? channel.members).filter((member) => !samePrincipal(member.principalId, viewer));
}

export function mentionNames(scopeId: string | null): string[] {
  const channel = currentChannels().find((candidate) => candidate.scopeId === scopeId);
  const room = channel && chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null);
  const people = (room?.members ?? channel?.members ?? []).map((member) => member.displayName);
  return [...railBots().map((bot) => bot.name), ...people, ...people.map((name) => name.split(" ")[0]!)];
}

export function channelTitle(channel: Titled): string {
  const others = channelOthers(channel);
  if (!others.length) return channel.name;
  if (others.length === 1) return others[0]!.displayName;
  return others.map((member) => member.displayName.split(" ")[0]).join(", ");
}

export async function openChannel(channel: Channel, historyMode: "push" | "replace" = "push"): Promise<void> {
  const push = historyMode === "push";
  if (push) showBotDetails(true);
  const navigation = beginNavigation();
  let shown = false;
  try {
    if (!push && appState.currentView !== "chats") switchView("chats", "replace");
    shown = startsSessions(channel) && openTimelineInCanvas(channel.scopeId);
  } finally {
    const whole = endNavigation(navigation);
    if (shown) syncUrlFromState(undefined, push && whole ? "push" : "replace");
  }
  if (shown) return;
  let latest: CoreSession | undefined = channel.sessions[0];
  if (!latest) {
    await loadScopeSessions(channel.scopeId);
    latest = currentChannels().find((candidate) => candidate.scopeId === channel.scopeId)?.sessions[0];
  }
  if (latest) await openSession(latest, undefined, undefined, historyMode);
  else if (startsSessions(channel)) (push ? startNewChat : openNewChat)(channel.scopeId, channel.name);
}
