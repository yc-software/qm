import { html, nothing, render, type TemplateResult } from "lit";
import { live as liveValue } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, ChevronRight, EllipsisVertical, Lock, Plus, Search } from "lucide";
import { SHARED_BOT } from "../../chassis/src/main-chat";
import {
  askingSessions,
  botKeyIn,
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
import { BOT_STATE_LABELS, isBusy, type BotState } from "./bot-presence";
import { browsedScope, drawChannelDetails } from "./channel-details";
import { drawChannelTabs } from "./channel-tabs";
import {
  activeChannel,
  channelBotAvatar,
  channelGlyph,
  channelOthers,
  channelTitle,
  currentChannels,
  openChannel,
  type Channel,
} from "./channels";
import { groupAvatarStackTpl } from "./group-avatars";
import type { CoreSession } from "./core-bridge";
import { icon } from "./icons";
import { plainText, whenLabel } from "./chat-row";
import { activityOf, rowIndicators } from "./session-list";
import {
  liveThreads,
  personaMenuPopover,
  renderList,
  replyPreviews,
  sessionRow,
  sessionsState,
  sessionTitle,
  sharedSessionFooter,
  showsUnread,
  toggleSessionMenu,
} from "./sessions";
import { switchView } from "./shell";
import { onChatMembersChange } from "./members";
import { appState, botRailLayout, personasState } from "./shell-state";
import { redrawTimelinePane, threadPaneSessionId } from "./split";
import { tip } from "./tooltip";

const AVATAR_SIZE = 40;
const ROW_BOTS = 3;
const WEEK_MS = 7 * 86_400_000;

interface Contact {
  bot: RailBot;
  said: string;
  working: CoreSession | null;
  asking: CoreSession | null;
  unread: boolean;
  at: number;
  presence: BotState;
}

const foldsOpen = new Set<string>();
let query = "";

onChatMembersChange(() => {
  if (botRailLayout()) renderList();
});

function contactOf(
  bot: RailBot,
  sessions: readonly CoreSession[],
  live: ReadonlySet<string>,
  shared: readonly CoreSession[],
): Contact {
  const recent = [...sessions].sort((a, b) => activityOf(b) - activityOf(a));
  const main = mainChatOf(bot.key, sessions);
  const spoken = recent.find((session) => session !== main || replyPreviews.has(session.id));
  const everywhere = [...recent, ...shared];
  return {
    bot,
    said: [main, ...recent].map((session) => session && replyPreviews.get(session.id)).find(Boolean) ?? "",
    working: everywhere.find((session) => session !== main && rowIndicators(session, live).working) ?? null,
    asking: askingSessions(everywhere, live)[0] ?? null,
    unread: recent.some(showsUnread),
    at: spoken ? activityOf(spoken) : 0,
    presence: railPresence(bot, everywhere, live),
  };
}

function previewTpl(contact: Contact): TemplateResult | typeof nothing {
  const { asking, working, said } = contact;
  if (asking)
    return html`<b class="bot-contact-lead" data-state="waiting">${BOT_STATE_LABELS.waiting}</b> ·
      ${sessionTitle(asking)}`;
  if (working)
    return html`<b class="bot-contact-lead" data-state="working">${BOT_STATE_LABELS.working}</b> ·
      ${sessionTitle(working)}`;
  return said ? html`${plainText(said)}` : nothing;
}

function contactRow(contact: Contact, active: boolean): TemplateResult {
  const { bot } = contact;
  const persona = bot.persona;
  const menuKey = `bot:${bot.key}`;
  const menuOpen = sessionsState.openMenuId === menuKey;
  const preview = previewTpl(contact);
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
        ${railAvatar(bot, AVATAR_SIZE, contact.presence)}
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
          ${preview === nothing ? nothing : html`<span class="bot-contact-preview" dir="auto">${preview}</span>`}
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

function updatedThisWeek(at: number, unread: boolean, busy: boolean): boolean {
  return unread || busy || at >= Date.now() - WEEK_MS;
}

function quietLabel(count: number, noun: string): string {
  return `${count} more ${count === 1 ? noun : `${noun}s`} with no updates this week`;
}

function channelRow(channel: Channel, active: boolean): TemplateResult {
  const busy = channel.bots.filter((entry) => isBusy(entry.state));
  const unread = active ? 0 : channel.sessions.filter(showsUnread).length;
  const group = channel.kind === "group";
  const name = channelTitle(channel);
  const label = `${group ? "Open" : "Open channel"} ${name}${unread ? `, ${unread} unread` : ""}`;
  const faces = group ? groupAvatarStackTpl(channelOthers(channel)) : nothing;
  return html`<button
    class="channel-row ${active ? "active" : ""} ${unread ? "unread" : ""}"
    type="button"
    aria-label=${label}
    aria-current=${active ? "page" : nothing}
    @click=${() => void openChannel(channel)}
  >
    <span class="row-lead">${faces === nothing ? channelGlyph(channel, 16) : faces}</span>
    <span class="channel-row-name" dir="auto">${name}</span>
    ${channel.isPrivate ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 12)}</span>` : nothing}
    <span class="channel-row-tail">
      ${busy.slice(0, ROW_BOTS).map((entry) => channelBotAvatar(entry, 18))}
      ${busy.length > ROW_BOTS ? html`<span class="channel-row-more">+${busy.length - ROW_BOTS}</span>` : nothing}
      ${unread ? html`<span class="channel-row-count" aria-hidden="true">${unread}</span>` : nothing}
    </span>
  </button>`;
}

function channelSection(
  title: string,
  channels: readonly Channel[],
  shown: string | null,
  action: TemplateResult | typeof nothing = nothing,
): TemplateResult | typeof nothing {
  if (!channels.length) return nothing;
  return html`<section class="channel-section" aria-label=${title}>
    <div class="channel-section-head">
      <h2>${title}</h2>
      ${action}
    </div>
    ${repeat(
      channels,
      (channel) => channel.scopeId,
      (channel) => channelRow(channel, channel.scopeId === shown),
    )}
  </section>`;
}

function matches(term: string, ...texts: Array<string | null | undefined>): boolean {
  return !term || texts.some((text) => text?.toLowerCase().includes(term));
}

function channelSections(channels: readonly Channel[], shown: string | null, term: string): unknown {
  const used = channels.filter(
    (channel) =>
      (channel.listed || channel.scopeId === shown) &&
      matches(term, channel.name, ...channelOthers(channel).map((member) => member.displayName)),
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
      used.filter((channel) => channel.kind === "channel").sort((a, b) => a.name.localeCompare(b.name)),
      shown,
      browse,
    ),
    channelSection(
      "Direct messages",
      used.filter((channel) => channel.kind === "group"),
      shown,
    ),
  ];
}

function onSearch(event: Event): void {
  query = (event.currentTarget as HTMLInputElement).value;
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
  const strays = sessions.filter((session) => session.type === "dm" && !botKeyOf(session, known));
  const channels = currentChannels();
  const details = appState.botDetailsEl;
  let channel = channels.find((candidate) => candidate.scopeId === browsedScope());
  if (!botOpening() && appState.currentView === "chats") channel = activeChannel();
  let shown: string | null = null;
  details?.classList.toggle("browsing", channel !== undefined && channel.scopeId === browsedScope());
  if (channel && details) {
    closeBotDetails();
    drawChannelDetails(details, channel, live, threadPaneSessionId() !== null);
  } else shown = syncBotDetails(bots, sessionsOf);
  const thread = threadPaneSessionId() !== null;
  drawChannelTabs(appState.currentView === "chats" && !thread ? channel : undefined);
  redrawTimelinePane();
  const problem = botOpenError() || notice;
  const unbot = botDropHandlers(null, (s) => s.type !== "dm" && known.has(s.personaId ?? ""));
  const term = query.trim().toLowerCase();
  const workspace = appState.me?.companyName?.trim();
  const brandWork = channels.flatMap((entry) => entry.work).filter((session) => botKeyIn(session) === SHARED_BOT);
  const searches = channels.some((entry) => entry.listed) ? "Search bots, channels and people" : "Search bots";
  const contacts = bots
    .filter((bot) => matches(term, bot.name))
    .map((bot) => contactOf(bot, sessionsOf(bot.key), live, bot.key === PERSONAL_BOT ? brandWork : []))
    .sort(
      (a, b) =>
        Number(b.bot.key === PERSONAL_BOT) - Number(a.bot.key === PERSONAL_BOT) ||
        Number(b.presence === "waiting") - Number(a.presence === "waiting") ||
        b.at - a.at,
    );
  const current = (contact: Contact): boolean =>
    Boolean(term) ||
    contact.bot.key === shown ||
    contact.bot.key === PERSONAL_BOT ||
    updatedThisWeek(contact.at, contact.unread, isBusy(contact.presence));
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
        <h2 dir="auto">${workspace || "Bots"}</h2>
        <button class="btn" type="button" @click=${() => switchView("personas")}>
          ${icon(Plus, 14)}<span>New bot</span>
        </button>
      </div>
      <label class="list-search">
        ${icon(Search, 15)}
        <input
          type="search"
          aria-label=${searches}
          placeholder=${searches}
          .value=${liveValue(query)}
          @input=${onSearch}
        />
      </label>
      ${workspace ? html`<h3 class="bot-inbox-label">Bots</h3>` : nothing}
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
        ${channelSections(channels, channel?.scopeId ?? null, term)} ${sharedSessionFooter()}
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
