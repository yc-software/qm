import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, ChevronRight, Hash, Lock, Search, Users } from "lucide";
import { PERSONAL_BOT, railAvatar, railBots, showBotDetails, type RailBot } from "./bot-details";
import { botAvatarTpl, botState, type BotState } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import { contextsState } from "./contexts";
import { sharedContextLabel, type CoreContext, type CoreSession } from "./core-bridge";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import { activityOf, rowIndicators, sidebarSessions } from "./session-list";
import {
  isActiveRow,
  liveThreads,
  loadScopeSessions,
  openSession,
  renderList,
  sessionsState,
  sessionTitle,
  showsUnread,
  startNewChat,
} from "./sessions";
import { switchView } from "./shell";
import { personasState } from "./shell-state";
import { focusedPaneSession, singlePaneScopeId } from "./split";
import { tip } from "./tooltip";

export const WEEK_MS = 7 * 86_400_000;
const ROW_BOTS = 3;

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
  isPrivate: boolean;
  members: readonly Member[];
  sessions: CoreSession[];
  work: CoreSession[];
  bots: ChannelBot[];
  sessionCount: number;
  at: number;
}

const quietOpen = new Set<string>();

function plainName(label: string): string {
  return label.startsWith("#") ? label.slice(1) : label;
}

export function railBotOf(key: string, bots: readonly RailBot[] = railBots()): RailBot {
  return bots.find((bot) => bot.key === key) ?? { key, persona: null, name: "Bot" };
}

function botsOf(work: readonly CoreSession[], live: ReadonlySet<string>, bots: readonly RailBot[]): ChannelBot[] {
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
  for (const entry of found.values()) {
    const marks = entry.sessions.map((session) => rowIndicators(session, live));
    entry.state = botState(
      marks.some((mark) => mark.working),
      marks.some((mark) => mark.awaiting),
      false,
    );
  }
  const rank = (state: BotState): number => Number(state === "waiting") * 2 + Number(state === "working");
  return [...found.values()].sort((a, b) => rank(b.state) - rank(a.state) || a.bot.name.localeCompare(b.bot.name));
}

function channelsOf(
  contexts: readonly CoreContext[],
  sessions: readonly CoreSession[],
  live: ReadonlySet<string>,
): Channel[] {
  const found = new Map<string, Channel>();
  for (const context of contexts) {
    if (context.kind === "personal") continue;
    const people = (context.groupMembers ?? []).map((member) => member.displayName.split(" ")[0]!);
    found.set(context.scopeId, {
      scopeId: context.scopeId,
      kind: context.kind,
      name: people.length ? people.join(", ") : plainName(sharedContextLabel(context.scopeId, context.name) ?? ""),
      isPrivate: context.isPrivate === true,
      members: context.groupMembers ?? [],
      sessions: [],
      work: [],
      bots: [],
      sessionCount: context.sessionCount,
      at: context.lastActivityAt ?? 0,
    });
  }
  const open = sessions.filter((session) => !session.archived);
  for (const session of sidebarSessions(open)) {
    if (session.type === "dm") continue;
    let channel = found.get(session.scopeId);
    if (!channel) {
      channel = {
        scopeId: session.scopeId,
        kind: session.type,
        name:
          session.type === "channel" && session.channelName ? plainName(session.channelName) : sessionTitle(session),
        isPrivate: false,
        members: [],
        sessions: [],
        work: [],
        bots: [],
        sessionCount: 0,
        at: 0,
      };
      found.set(session.scopeId, channel);
    }
    channel.sessions.push(session);
    channel.at = Math.max(channel.at, activityOf(session));
  }
  const children = new Map<string, CoreSession[]>();
  for (const session of open) {
    if (!session.parentSessionId) continue;
    const siblings = children.get(session.parentSessionId);
    if (siblings) siblings.push(session);
    else children.set(session.parentSessionId, [session]);
  }
  const bots = railBots();
  for (const channel of found.values()) {
    channel.sessions.sort((a, b) => activityOf(b) - activityOf(a));
    channel.sessionCount = Math.max(channel.sessionCount, channel.sessions.length);
    const seen = new Set<string>();
    const queue = [...channel.sessions];
    for (let session = queue.shift(); session; session = queue.shift()) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      channel.work.push(session);
      queue.push(...(children.get(session.id) ?? []));
    }
    channel.bots = botsOf(channel.work, live, bots);
  }
  return [...found.values()].sort((a, b) => b.at - a.at);
}

let memo: { key: readonly unknown[]; channels: Channel[] } | null = null;

export function currentChannels(): Channel[] {
  const live = liveThreads();
  const key = [sessionsState.list, contextsState.list, personasState.list, sessionsState.webOnly, [...live].join("|")];
  if (memo && memo.key.every((part, i) => part === key[i])) return memo.channels;
  const sessions = sessionsState.webOnly
    ? sessionsState.list.filter((session) => session.surface === "web")
    : sessionsState.list;
  memo = { key, channels: channelsOf(contextsState.list, sessions, live) };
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

export function channelGlyph(channel: Pick<Channel, "kind" | "isPrivate">, size: number): TemplateResult {
  if (channel.kind === "group") return icon(Users, size);
  return icon(channel.isPrivate ? Lock : Hash, size);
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

export async function openChannel(channel: Channel): Promise<void> {
  showBotDetails(true);
  try {
    if (!channel.sessions.length && channel.sessionCount) await loadScopeSessions(channel.scopeId);
    const latest = sidebarSessions(sessionsState.list)
      .filter((session) => session.scopeId === channel.scopeId && !session.archived)
      .sort((a, b) => activityOf(b) - activityOf(a))[0];
    if (latest) await openSession(latest);
    else startNewChat(channel.scopeId, channel.name);
  } catch (error) {
    reportHandledError("web:open_channel", error);
    startNewChat(channel.scopeId, channel.name);
  }
}

function channelRow(channel: Channel, active: boolean): TemplateResult {
  const busy = channel.bots.filter((entry) => entry.state !== "resting");
  const unread = channel.sessions.filter(showsUnread).length;
  const group = channel.kind === "group";
  const label = `${group ? "Open" : "Open channel"} ${channel.name}${unread ? `, ${unread} unread` : ""}`;
  return html`<button
    class="channel-row ${active ? "active" : ""} ${unread ? "unread" : ""}"
    type="button"
    aria-label=${label}
    aria-current=${active ? "page" : nothing}
    @click=${() => void openChannel(channel)}
  >
    <span class="channel-row-glyph"
      >${group && channel.members.length ? groupAvatarStackTpl(channel.members) : channelGlyph(channel, 15)}</span
    >
    <span class="channel-row-name" dir="auto">${channel.name}</span>
    <span class="channel-row-tail">
      ${busy.slice(0, ROW_BOTS).map((entry) => channelBotAvatar(entry, 18))}
      ${unread ? html`<span class="nav-badge" aria-hidden="true">${unread}</span>` : nothing}
    </span>
  </button>`;
}

function isCurrent(channel: Channel, active: boolean): boolean {
  return (
    active ||
    channel.at >= Date.now() - WEEK_MS ||
    channel.sessions.some(showsUnread) ||
    channel.bots.some((entry) => entry.state !== "resting")
  );
}

function section(
  title: string,
  noun: string,
  channels: readonly Channel[],
  shown: string | null,
  action: TemplateResult | typeof nothing = nothing,
): TemplateResult | typeof nothing {
  if (!channels.length) return nothing;
  const rows = (list: readonly Channel[]): unknown =>
    repeat(
      list,
      (channel) => channel.scopeId,
      (channel) => channelRow(channel, channel.scopeId === shown),
    );
  const quiet = channels.filter((channel) => !isCurrent(channel, channel.scopeId === shown));
  const current = channels.filter((channel) => !quiet.includes(channel));
  const open = quietOpen.has(title);
  return html`<section class="channel-section" aria-label=${title}>
    <div class="channel-section-head">
      <h2>${title}</h2>
      ${action}
    </div>
    ${rows(current)}
    ${
      quiet.length
        ? html`<button
              class="archived-toggle"
              type="button"
              aria-expanded=${open ? "true" : "false"}
              @click=${() => {
                if (!quietOpen.delete(title)) quietOpen.add(title);
                renderList();
              }}
            >
              ${icon(open ? ChevronDown : ChevronRight, 14)}
              <span>${quiet.length} more ${quiet.length === 1 ? noun : `${noun}s`} with no updates this week</span>
            </button>
            ${open ? rows(quiet) : nothing}`
        : nothing
    }
  </section>`;
}

export function channelSections(channels: readonly Channel[], shown: string | null): unknown {
  const used = channels.filter((channel) => channel.sessionCount > 0 || channel.scopeId === shown);
  const browse = html`<button
    class="icon-btn"
    type="button"
    aria-label="Browse channels"
    ${tip("Browse channels")}
    @click=${() => switchView("contexts")}
  >
    ${icon(Search, 15)}
  </button>`;
  return [
    section(
      "Channels",
      "channel",
      used.filter((channel) => channel.kind === "channel"),
      shown,
      browse,
    ),
    section(
      "Direct messages",
      "conversation",
      used.filter((channel) => channel.kind === "group"),
      shown,
    ),
  ];
}
