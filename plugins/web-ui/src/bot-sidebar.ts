import { html, nothing, render, type TemplateResult } from "lit";
import { live as liveValue } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, ChevronRight, EllipsisVertical, Lock, Plus, Search } from "lucide";
import {
  botAbout,
  botKeyOf,
  botOpenError,
  dayLabel,
  latestUpdate,
  mainChatOf,
  openBot,
  PERSONAL_BOT,
  railAvatar,
  railBots,
  railPresence,
  subagentsByBot,
  syncBotDetails,
  waitingAsk,
  type RailBot,
} from "./bot-details";
import { BOT_STATE_LABELS, botTintStyle, type BotState } from "./bot-presence";
import type { CoreSession } from "./core-bridge";
import { icon } from "./icons";
import { activityOf, rowIndicators } from "./session-list";
import {
  liveThreads,
  personaMenuPopover,
  renderList,
  sessionRow,
  sessionsState,
  sessionTitle,
  showsUnread,
  toggleSessionMenu,
} from "./sessions";
import { switchView } from "./shell";
import { personasState } from "./shell-state";
import { tip } from "./tooltip";

const AVATAR_SIZE = 40;
const SHARED_SHOWN = 12;
const WEEK_MS = 7 * 86_400_000;

interface Contact {
  bot: RailBot;
  main: CoreSession | null;
  working: CoreSession | null;
  waiting: CoreSession | null;
  at: number;
  presence: BotState;
  unread: boolean;
}

let query = "";
let quietOpen = false;
let sharedOpen = false;
let sharedAll = false;

function whenLabel(at: number): string {
  if (!at) return "";
  const day = dayLabel(at);
  return day === "Today" ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : day;
}

function contactOf(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): Contact {
  const recent = [...sessions].sort((a, b) => activityOf(b) - activityOf(a));
  const waiting = sessions.find((session) => {
    const ind = rowIndicators(session, live);
    return Boolean(session.id) && !ind.working && ind.awaiting;
  });
  const presence = railPresence(bot, sessions, live);
  const main = mainChatOf(bot.key, sessions) ?? null;
  return {
    bot,
    main,
    working:
      recent.find((session) => session.parentSessionId && rowIndicators(session, live).working) ??
      recent.find((session) => rowIndicators(session, live).working) ??
      null,
    waiting: waiting ?? null,
    at: recent[0] ? activityOf(recent[0]) : 0,
    presence,
    unread: main ? showsUnread(main) : sessions.some(showsUnread),
  };
}

function previewTpl(contact: Contact): TemplateResult {
  const { main, working, waiting } = contact;
  if (waiting) return html`<b class="bot-contact-lead needs-you">Needs you</b> · ${waitingAsk(waiting)}`;
  if (working) return html`<b class="bot-contact-lead">Working</b> · ${sessionTitle(working)}`;
  const update = main ? latestUpdate(main) : null;
  if (update === undefined) return html``;
  return html`${update || botAbout(contact.bot) || "No messages yet."}`;
}

function contactRow(contact: Contact, active: boolean): TemplateResult {
  const { bot } = contact;
  const persona = bot.persona;
  const menuKey = `bot:${bot.key}`;
  const menuOpen = sessionsState.openMenuId === menuKey;
  const state = [active ? "active" : "", menuOpen ? "menu-open" : "", contact.unread ? "unread" : ""];
  return html`
    <div
      class="bot-contact-head ${state.join(" ")}"
      style=${bot.persona ? botTintStyle(bot.persona) : nothing}
      data-glide=${menuKey}
    >
      <button
        class="bot-contact-open"
        type="button"
        aria-label=${`Open ${bot.name}, ${BOT_STATE_LABELS[contact.presence]}`}
        aria-current=${active ? "page" : nothing}
        @click=${() => void openBot(bot)}
      >
        ${railAvatar(bot, AVATAR_SIZE, contact.presence)}
        <span class="bot-contact-text">
          <span class="bot-contact-top">
            <span class="bot-contact-name" dir="auto"
              >${bot.name}${
                bot.key === PERSONAL_BOT
                  ? html`<span class="bot-contact-private" aria-label="Private to you" ${tip("Private to you")}
                      >${icon(Lock, 11)}</span
                    >`
                  : nothing
              }</span
            >
            <time class="bot-contact-when">${whenLabel(contact.at)}</time>
          </span>
          <span class="bot-contact-preview" dir="auto">${previewTpl(contact)}</span>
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

function onSearch(event: Event): void {
  query = (event.currentTarget as HTMLInputElement).value;
  renderList();
}

function toggleShared(): void {
  sharedOpen = !sharedOpen;
  renderList();
}

function toggleSharedAll(): void {
  sharedAll = !sharedAll;
  renderList();
}

function toggleQuiet(): void {
  quietOpen = !quietOpen;
  renderList();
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
  const shared = sessions.filter((session) => !botKeyOf(session, known)).sort((a, b) => activityOf(b) - activityOf(a));
  const shown = syncBotDetails(bots, sessionsOf);
  const problem = botOpenError() || notice;
  const term = query.trim().toLowerCase();
  const contacts = bots
    .filter((bot) => !term || bot.name.toLowerCase().includes(term))
    .map((bot) => contactOf(bot, sessionsOf(bot.key), live))
    .sort(
      (a, b) =>
        Number(b.bot.key === PERSONAL_BOT) - Number(a.bot.key === PERSONAL_BOT) ||
        Number(b.presence === "waiting") - Number(a.presence === "waiting") ||
        b.at - a.at,
    );
  const weekAgo = Date.now() - WEEK_MS;
  const current = (contact: Contact): boolean =>
    Boolean(term) ||
    contact.at >= weekAgo ||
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
        <button class="bot-inbox-new" type="button" @click=${() => switchView("personas")}>
          ${icon(Plus, 14)}<span>New bot</span>
        </button>
      </div>
      <label class="bot-inbox-search">
        ${icon(Search, 15)}
        <input
          type="search"
          aria-label="Search bots"
          placeholder="Search bots"
          .value=${liveValue(query)}
          @input=${onSearch}
        />
      </label>
      <div class="bot-contacts">${rows(contacts.filter(current))}</div>
      ${
        quiet.length
          ? html`<button
                class="bot-contacts-more"
                type="button"
                aria-expanded=${quietOpen ? "true" : "false"}
                @click=${toggleQuiet}
              >
                ${icon(quietOpen ? ChevronDown : ChevronRight, 14)}
                <span>${quiet.length} more ${quiet.length === 1 ? "bot" : "bots"} with no updates this week</span>
              </button>
              ${quietOpen ? html`<div class="bot-contacts">${rows(quiet)}</div>` : nothing}`
          : nothing
      }
      ${
        shared.length
          ? html`<button
                class="bot-contacts-more"
                type="button"
                aria-expanded=${sharedOpen ? "true" : "false"}
                @click=${toggleShared}
              >
                ${icon(sharedOpen ? ChevronDown : ChevronRight, 14)}
                <span>${shared.length} shared ${shared.length === 1 ? "chat" : "chats"} with no bot</span>
              </button>
              ${
                sharedOpen
                  ? html`<div class="bot-shared">
                      ${shared.slice(0, sharedAll ? shared.length : SHARED_SHOWN).map((session) => sessionRow(session))}
                    </div>`
                  : nothing
              }
              ${
                sharedOpen && shared.length > SHARED_SHOWN
                  ? html`<button
                      class="bot-contacts-more"
                      type="button"
                      aria-expanded=${sharedAll ? "true" : "false"}
                      @click=${toggleSharedAll}
                    >
                      <span>${sharedAll ? "Show fewer" : `Show all ${shared.length}`}</span>
                    </button>`
                  : nothing
              }`
          : nothing
      }
      ${problem ? html`<div class="empty" role="alert" style="padding:16px">${problem}</div>` : nothing}
    `,
    host,
  );
}
