import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, ChevronRight, EllipsisVertical, Lock, Plus } from "lucide";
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
import { activeChannel, channelSections, currentChannels, WEEK_MS } from "./channels";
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

interface Contact {
  bot: RailBot;
  said: string;
  unread: boolean;
  at: number;
  presence: BotState;
}

let quietOpen = false;
let straysOpen = false;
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

function toggleStrays(): void {
  straysOpen = !straysOpen;
  renderList();
}

function toggleQuiet(): void {
  quietOpen = !quietOpen;
  renderList();
}

function revealQuiet(e: DragEvent): void {
  if (!quietOpen && e.dataTransfer?.types.includes(SESSION_DRAG_TYPE)) toggleQuiet();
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
  const problem = botOpenError() || notice;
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
          ? html`<button
                class="archived-toggle"
                type="button"
                aria-expanded=${quietOpen ? "true" : "false"}
                @click=${toggleQuiet}
                @dragenter=${revealQuiet}
              >
                ${icon(quietOpen ? ChevronDown : ChevronRight, 14)}
                <span>${quiet.length} more ${quiet.length === 1 ? "bot" : "bots"} with no updates this week</span>
              </button>
              ${quietOpen ? html`<div class="bot-contacts">${rows(quiet)}</div>` : nothing}`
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
          ? html`<button
                class="archived-toggle"
                type="button"
                aria-expanded=${straysOpen ? "true" : "false"}
                @click=${toggleStrays}
              >
                ${icon(straysOpen ? ChevronDown : ChevronRight, 14)}
                <span>Chats with other bots</span>
              </button>
              ${straysOpen ? html`<div class="bot-strays">${strays.map((session) => sessionRow(session))}</div>` : nothing}`
          : nothing
      }
      ${problem ? html`<div class="empty" role="alert" style="padding:16px">${problem}</div>` : nothing}
    `,
    host,
  );
}
