import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, ChevronRight, EllipsisVertical, Lock, Plus, Search } from "lucide";
import {
  botKeyOf,
  botOpenError,
  botOpening,
  closeBotDetails,
  mainChatOf,
  openBot,
  PERSONAL_BOT,
  privateNote,
  railAvatar,
  railBots,
  railPresence,
  subagentsByBot,
  syncBotDetails,
  type RailBot,
} from "./bot-details";
import { botDropHandlers, SESSION_DRAG_TYPE } from "./bot-drop";
import { BOT_STATE_LABELS, type BotState } from "./bot-presence";
import { browsedScope, drawChannelDetails } from "./channel-details";
import {
  activeChannel,
  channelBotAvatar,
  channelGlyph,
  channelOpenError,
  currentChannels,
  openChannel,
  type Channel,
} from "./channels";
import { groupAvatarStackTpl } from "./group-avatars";
import type { CoreSession } from "./core-bridge";
import { icon } from "./icons";
import { plainText, whenLabel } from "./chat-row";
import { activityOf } from "./session-list";
import {
  liveThreads,
  personaMenuPopover,
  renderList,
  replyPreviews,
  sessionRow,
  sessionsState,
  showsUnread,
  toggleSessionMenu,
} from "./sessions";
import { sessionsNeedingYou } from "./activity";
import { renderSidebarTop, switchView } from "./shell";
import { appState, personasState } from "./shell-state";
import { tip } from "./tooltip";

const AVATAR_SIZE = 32;
const ROW_BOTS = 3;
const WEEK_MS = 7 * 86_400_000;

interface Contact {
  bot: RailBot;
  said: string;
  unread: boolean;
  at: number;
  presence: BotState;
}

const foldsOpen = new Set<string>();
let drawnNeeds = 0;

function contactOf(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): Contact {
  const recent = [...sessions].sort((a, b) => activityOf(b) - activityOf(a));
  const main = mainChatOf(bot.key, sessions);
  const spoken = recent.find((session) => session !== main || replyPreviews.has(session.id));
  return {
    bot,
    said: [main, ...recent].map((session) => session && replyPreviews.get(session.id)).find(Boolean) ?? "",
    unread: recent.some(showsUnread),
    at: spoken ? activityOf(spoken) : 0,
    presence: railPresence(bot, sessions, live),
  };
}

function contactRow(contact: Contact, active: boolean): TemplateResult {
  const { bot } = contact;
  const persona = bot.persona;
  const menuKey = `bot:${bot.key}`;
  const menuOpen = sessionsState.openMenuId === menuKey;
  const state = [active ? "active" : "", menuOpen ? "menu-open" : "", contact.unread ? "unread" : ""];
  const drop = persona
    ? botDropHandlers(persona.id)
    : botDropHandlers(null, (s) => Boolean(s.personaId) && s.type === "dm");
  return html`
    <div
      class="bot-contact-head ${state.join(" ")}"
      data-glide=${menuKey}
      @dragenter=${drop.dragenter}
      @dragover=${drop.dragover}
      @dragleave=${drop.dragleave}
      @drop=${drop.drop}
    >
      <button
        class="bot-contact-open"
        type="button"
        aria-label=${`Open ${bot.name}, ${BOT_STATE_LABELS[contact.presence]}`}
        aria-current=${active ? "page" : nothing}
        @click=${() => void openBot(bot)}
      >
        ${railAvatar(bot, AVATAR_SIZE)}
        <span class="bot-contact-text">
          <span class="bot-contact-top">
            <span class="bot-contact-name" dir="auto"
              >${bot.name}${
                bot.key === PERSONAL_BOT
                  ? html`<span class="bot-contact-private" aria-label="Private to you" ${tip(privateNote())}
                      >${icon(Lock, 11)}</span
                    >`
                  : nothing
              }</span
            >
            ${
              contact.unread
                ? html`<span class="row-lead"><span class="unread-dot" role="img" aria-label="Unread"></span></span>`
                : nothing
            }
            <time class="bot-contact-when">${contact.at ? whenLabel(contact.at) : nothing}</time>
          </span>
          ${
            contact.said
              ? html`<span class="bot-contact-preview" dir="auto">${plainText(contact.said)}</span>`
              : nothing
          }
        </span>
      </button>
      ${
        persona
          ? html`<div class="session-menu bot-contact-menu ${menuOpen ? "menu-open" : ""}">
              <button
                class="session-menu-btn"
                data-menu-id=${menuKey}
                type="button"
                aria-label=${`Options for ${bot.name}`}
                aria-haspopup="menu"
                aria-expanded=${menuOpen ? "true" : "false"}
                ${tip("Bot options")}
                @click=${(e: Event) => toggleSessionMenu(e, menuKey)}
              >
                ${icon(EllipsisVertical, 15)}
              </button>
              ${menuOpen ? personaMenuPopover(persona.id) : nothing}
            </div>`
          : nothing
      }
    </div>
  `;
}

function foldTpl(key: string, label: string, rows: () => unknown, opensOnDrag = false): TemplateResult {
  const open = foldsOpen.has(key);
  const toggle = (): void => {
    if (!foldsOpen.delete(key)) foldsOpen.add(key);
    renderList();
  };
  const reveal = (e: DragEvent): void => {
    if (opensOnDrag && !open && e.dataTransfer?.types.includes(SESSION_DRAG_TYPE)) toggle();
  };
  return html`<button
      class="archived-toggle"
      type="button"
      aria-expanded=${open ? "true" : "false"}
      @click=${toggle}
      @dragenter=${reveal}
    >
      ${icon(open ? ChevronDown : ChevronRight, 14)}<span>${label}</span>
    </button>
    ${open ? rows() : nothing}`;
}

function quietLabel(count: number, noun: string): string {
  return `${count} more ${count === 1 ? noun : `${noun}s`} with no updates this week`;
}

function channelRow(channel: Channel, active: boolean): TemplateResult {
  const busy = channel.bots.filter((entry) => entry.state === "working" || entry.state === "waiting");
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
    ${channel.isPrivate ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 12)}</span>` : nothing}
    <span class="channel-row-tail">
      ${busy.slice(0, ROW_BOTS).map((entry) => channelBotAvatar(entry, 18))}
      ${busy.length > ROW_BOTS ? html`<span class="channel-row-more">+${busy.length - ROW_BOTS}</span>` : nothing}
      ${unread ? html`<span class="nav-badge" aria-hidden="true">${unread}</span>` : nothing}
    </span>
  </button>`;
}

function channelSection(
  title: string,
  noun: string,
  channels: readonly Channel[],
  shown: string | null,
  action: TemplateResult | typeof nothing = nothing,
): TemplateResult | typeof nothing {
  if (!channels.length) return nothing;
  const weekAgo = Date.now() - WEEK_MS;
  const current = (channel: Channel): boolean =>
    channel.scopeId === shown ||
    channel.at >= weekAgo ||
    channel.sessions.some(showsUnread) ||
    channel.bots.some((entry) => entry.state === "working" || entry.state === "waiting");
  const quiet = channels.filter((channel) => !current(channel));
  const rows = (list: readonly Channel[]): unknown =>
    repeat(
      list,
      (channel) => channel.scopeId,
      (channel) => channelRow(channel, channel.scopeId === shown),
    );
  return html`<section class="channel-section" aria-label=${title}>
    <div class="channel-section-head">
      <h2>${title}</h2>
      ${action}
    </div>
    ${rows(channels.filter(current))}
    ${quiet.length ? foldTpl(title, quietLabel(quiet.length, noun), () => rows(quiet)) : nothing}
  </section>`;
}

function channelSections(channels: readonly Channel[], shown: string | null): unknown {
  const used = channels.filter(
    (channel) =>
      channel.scopeId === shown || (sessionsState.webOnly ? channel.sessions.length > 0 : channel.sessionCount > 0),
  );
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
    channelSection(
      "Channels",
      "channel",
      used.filter((channel) => channel.kind === "channel"),
      shown,
      browse,
    ),
    channelSection(
      "Direct messages",
      "conversation",
      used.filter((channel) => channel.kind === "group"),
      shown,
    ),
  ];
}

export function drawBotSidebar(host: HTMLElement, sessions: readonly CoreSession[], notice: string): void {
  const bots = railBots();
  const known = new Set(personasState.list.map((persona) => persona.id));
  const live = liveThreads();
  const byBot = new Map<string, CoreSession[]>();
  for (const session of sessions) {
    const key = botKeyOf(session, known);
    if (!key) continue;
    const group = byBot.get(key);
    if (group) group.push(session);
    else byBot.set(key, [session]);
  }
  for (const [key, subagents] of subagentsByBot()) byBot.set(key, [...(byBot.get(key) ?? []), ...subagents]);
  const sessionsOf = (key: string): CoreSession[] => byBot.get(key) ?? [];
  const strays = sessions.filter((session) => session.type === "dm" && !botKeyOf(session, known));
  const channels = currentChannels();
  const details = appState.botDetailsEl;
  let channel = channels.find((candidate) => candidate.scopeId === browsedScope());
  if (!botOpening() && appState.currentView === "chats") channel = activeChannel(channels);
  let shown: string | null = null;
  if (channel && details) {
    closeBotDetails();
    drawChannelDetails(details, channel, live);
  } else shown = syncBotDetails(bots, sessionsOf);
  const needs = sessionsNeedingYou(live).length;
  if (needs !== drawnNeeds) {
    drawnNeeds = needs;
    renderSidebarTop();
  }
  const problem = botOpenError() || channelOpenError() || notice;
  const unbot = botDropHandlers(null, (s) => s.type !== "dm" && known.has(s.personaId ?? ""));
  const contacts = bots
    .map((bot) => contactOf(bot, sessionsOf(bot.key), live))
    .sort(
      (a, b) =>
        Number(b.bot.key === PERSONAL_BOT) - Number(a.bot.key === PERSONAL_BOT) ||
        Number(b.presence === "waiting") - Number(a.presence === "waiting") ||
        b.at - a.at,
    );
  const weekAgo = Date.now() - WEEK_MS;
  const current = (contact: Contact): boolean =>
    contact.at >= weekAgo ||
    contact.unread ||
    contact.presence === "working" ||
    contact.presence === "waiting" ||
    contact.bot.key === shown ||
    contact.bot.key === PERSONAL_BOT;
  const quiet = contacts.filter((contact) => !current(contact));
  const rows = (list: readonly Contact[]): unknown =>
    repeat(
      list,
      (contact) => contact.bot.key,
      (contact) => contactRow(contact, contact.bot.key === shown),
    );
  render(
    html`
      <div class="bot-inbox-top">
        <h2>Bots</h2>
        <button
          class="icon-btn"
          type="button"
          aria-label="New bot"
          ${tip("New bot")}
          @click=${() => switchView("personas")}
        >
          ${icon(Plus, 16)}
        </button>
      </div>
      <div class="bot-contacts">${rows(contacts.filter(current))}</div>
      ${
        quiet.length
          ? foldTpl(
              "bots",
              quietLabel(quiet.length, "bot"),
              () => html`<div class="bot-contacts">${rows(quiet)}</div>`,
              true,
            )
          : nothing
      }
      <div
        class="bot-shared"
        @dragenter=${unbot.dragenter}
        @dragover=${unbot.dragover}
        @dragleave=${unbot.dragleave}
        @drop=${unbot.drop}
      >
        ${channelSections(channels, channel?.scopeId ?? null)}
      </div>
      ${
        strays.length
          ? foldTpl(
              "strays",
              "Chats with other bots",
              () => html`<div class="bot-strays">${strays.map((session) => sessionRow(session))}</div>`,
            )
          : nothing
      }
      ${problem ? html`<div class="empty" role="alert" style="padding:16px">${problem}</div>` : nothing}
    `,
    host,
  );
}
