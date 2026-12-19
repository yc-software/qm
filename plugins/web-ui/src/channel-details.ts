import "./channels.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { ChevronRight, Clock, FileText, MessagesSquare, Plus, Rocket, Settings2, X } from "lucide";
import { botDetailsShown, showBotDetails } from "./bot-details";
import { BOT_STATE_LABELS } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import {
  channelBotAvatar,
  channelBots,
  channelGlyph,
  channelWork,
  openChannel,
  type Channel,
  type ChannelBot,
} from "./channels";
import { liveTimer, whenLabel } from "./chat-row";
import {
  contextsState,
  drawContexts,
  fetchScopeResources,
  openContextDetail,
  type ScopeResourcesView,
} from "./contexts";
import type { CoreSession } from "./core-bridge";
import { fileContentUrl } from "./core-fetch";
import { cronNextFire, describeSchedule, formatCronDateTime } from "./cron-format";
import { cronTitle, openCronById } from "./crons";
import { previewFile } from "./file-open.ts";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import { chatRoom, onChatMembersChange, peopleNames, type ChatMember } from "./members";
import { activityOf, rowIndicators } from "./session-list";
import {
  isActiveRow,
  loadScopeSessions,
  openSession,
  renderList,
  rowLead,
  sessionTitle,
  startNewChat,
} from "./sessions";
import { appState } from "./shell-state";
import { switchView } from "./shell";
import { tip } from "./tooltip";

const HEADER_BOTS = 3;
const NAMED_PEOPLE = 4;
const LISTED_FILES = 4;

const resources = new Map<string, ScopeResourcesView>();
let loadedScope: string | null = null;
let watchingMembers = false;
let browsed: string | null = null;

export function resetChannelDetails(): void {
  resources.clear();
  loadedScope = null;
  browsed = null;
}

export function browsedScope(): string | null {
  return appState.currentView === "contexts" ? browsed : null;
}

export function browseChannel(scopeId: string | null): void {
  browsed = scopeId;
  if (scopeId) showBotDetails(true);
  else renderList();
  drawContexts();
}

function load(channel: Channel): void {
  if (!watchingMembers) {
    watchingMembers = true;
    onChatMembersChange(() => {
      if (loadedScope) renderList();
    });
  }
  if (loadedScope === channel.scopeId) return;
  const scope = channel.scopeId;
  loadedScope = scope;
  const user = appState.me?.user;
  const current = (): boolean => loadedScope === scope && appState.me?.user === user;
  void fetchScopeResources(scope)
    .then((found) => {
      if (appState.me?.user !== user) return;
      resources.set(scope, found);
      if (current()) renderList();
    })
    .catch((error: unknown) => reportHandledError("web:channel_resources", error));
  if (channel.sessionCount > channel.sessions.length)
    void loadScopeSessions(scope)
      .then(() => {
        if (current()) renderList();
      })
      .catch((error: unknown) => reportHandledError("web:channel_sessions", error));
}

export function channelPeople(channel: Channel): readonly ChatMember[] {
  return chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null)?.members ?? [];
}

function visibility(channel: Channel): string {
  if (channel.kind === "group") return "Only the people here";
  return channel.isPrivate ? "Private channel" : "Open channel";
}

function waitingOf(work: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return work.filter((session) => {
    const mark = rowIndicators(session, live);
    return !mark.working && mark.awaiting;
  });
}

function botLine(entry: ChannelBot, live: ReadonlySet<string>): TemplateResult {
  const busy =
    entry.sessions.find((session) => rowIndicators(session, live).working) ??
    waitingOf(entry.sessions, live)[0] ??
    entry.sessions[0]!;
  const idle = entry.state === "resting";
  return html`<button
    class="channel-line"
    type="button"
    aria-label=${`${entry.bot.name}, ${BOT_STATE_LABELS[entry.state]}, ${sessionTitle(busy)}`}
    @click=${() => void openSession(busy)}
  >
    ${channelBotAvatar(entry, 30)}
    <span class="channel-line-text">
      <span class="tl" dir="auto">${entry.bot.name}</span>
      <span class="channel-line-sub" dir="auto"
        >${idle ? nothing : html`<b data-state=${entry.state}>${BOT_STATE_LABELS[entry.state]}</b> · `}${sessionTitle(
          busy,
        )}</span
      >
    </span>
  </button>`;
}

function sessionLine(session: CoreSession, bots: readonly ChannelBot[], live: ReadonlySet<string>): TemplateResult {
  const mark = rowIndicators(session, live);
  const bot = bots.find((entry) => entry.sessions.includes(session))?.bot.name;
  let state = "";
  if (mark.working) state = "working";
  else if (mark.awaiting) state = "needs you";
  else if (session.lastTurnFailed) state = "stopped on an error";
  const current = isActiveRow(session);
  return html`<button
    class="channel-line ${current ? "current" : ""}"
    type="button"
    data-session-id=${session.id}
    aria-current=${current ? "page" : nothing}
    @click=${() => void openSession(session)}
  >
    <span class="row-lead">${rowLead(session, mark, false)}</span>
    <span class="channel-line-text">
      <span class="tl" dir="auto">${sessionTitle(session)}</span>
      <span class="channel-line-sub" dir="auto">${[bot, state].filter(Boolean).join(" · ")}</span>
    </span>
    ${
      mark.working
        ? liveTimer(true, session.workingSince ?? activityOf(session))
        : html`<time class="row-when">${whenLabel(activityOf(session))}</time>`
    }
  </button>`;
}

function routinesTpl(found: ScopeResourcesView | undefined): TemplateResult | typeof nothing {
  const routines = (found?.crons ?? [])
    .filter((cron) => cron.enabled && !cron.archived)
    .sort((a, b) => (cronNextFire(a) ?? Infinity) - (cronNextFire(b) ?? Infinity));
  if (!routines.length) return nothing;
  return html`<section class="bot-details-section">
    <h3>Routines</h3>
    ${routines.map((cron) => {
      const next = cronNextFire(cron);
      return html`<button
        class="channel-line"
        type="button"
        @click=${() => {
          openCronById(cron.id);
          switchView("crons");
        }}
      >
        <span class="row-lead">${icon(Clock, 14)}</span>
        <span class="channel-line-text">
          <span class="tl" dir="auto">${cronTitle(cron)}</span>
          <span class="channel-line-sub">${describeSchedule(cron.schedule)}</span>
        </span>
        ${
          next
            ? html`<time class="row-when">${formatCronDateTime(next, Date.now(), cron.schedule.timezone)}</time>`
            : nothing
        }
      </button>`;
    })}
  </section>`;
}

function sharedTpl(channel: Channel, found: ScopeResourcesView | undefined): TemplateResult | typeof nothing {
  if (!found || (!found.files.length && !found.apps.length)) return nothing;
  const listed = contextsState.list.some((context) => context.scopeId === channel.scopeId);
  return html`<section class="bot-details-section">
    <h3>
      Shared
      here${
        listed
          ? html`<button class="channel-link" type="button" @click=${() => openContextDetail(channel.scopeId)}>
              View all
            </button>`
          : nothing
      }
    </h3>
    ${found.apps.map(
      (app) =>
        html`<div class="channel-line static">
          <span class="row-lead">${icon(Rocket, 14)}</span>
          <span class="channel-line-text"><span class="tl" dir="auto">${app.name}</span></span>
          <span class="row-when">app</span>
        </div>`,
    )}
    ${found.files.slice(0, LISTED_FILES).map((file) => {
      const url = fileContentUrl(file.id, file.name);
      const row = html`<span class="row-lead">${icon(FileText, 14)}</span>
        <span class="channel-line-text"><span class="tl" dir="auto">${file.name}</span></span>
        <time class="row-when">${whenLabel(file.createdAt)}</time>`;
      return file.openable
        ? html`<a
            class="channel-line"
            href=${url}
            target="_blank"
            rel="noreferrer"
            @click=${(event: MouseEvent) => previewFile(event, file.name, url, file.mimetype)}
            >${row}</a
          >`
        : html`<div class="channel-line static">${row}</div>`;
    })}
  </section>`;
}

function peopleTpl(people: readonly ChatMember[]): TemplateResult | typeof nothing {
  if (!people.length) return nothing;
  const named = people.slice(0, NAMED_PEOPLE).map((person) => ({ displayName: person.displayName.split(" ")[0]! }));
  const rest = people.length - named.length;
  return html`<section class="bot-details-section">
    <h3>People</h3>
    <div class="channel-line static">
      ${groupAvatarStackTpl(people)}
      <span class="channel-line-text"
        ><span class="tl" dir="auto">${peopleNames(named)}${rest > 0 ? ` +${rest}` : ""}</span></span
      >
    </div>
  </section>`;
}

function detailsTpl(channel: Channel, live: ReadonlySet<string>): TemplateResult {
  const work = channelWork(channel);
  const waiting = waitingOf(work, live);
  const bots = channelBots(channel, live);
  const people = channelPeople(channel);
  const found = resources.get(channel.scopeId);
  const listed = contextsState.list.some((context) => context.scopeId === channel.scopeId);
  const browsing = browsedScope() === channel.scopeId;
  const rows = [...work].sort(
    (a, b) => Number(waiting.includes(b)) - Number(waiting.includes(a)) || activityOf(b) - activityOf(a),
  );
  return html`
    <div class="bot-details-top">
      <span class="channel-details-glyph">${channelGlyph(channel, 18)}</span>
      <h2 dir="auto">
        <span class="bot-details-name">${channel.name}</span>
        <span class="bot-details-role">${people.length ? `${people.length} people · ` : ""}${visibility(channel)}</span>
      </h2>
      <span class="bot-details-actions">
        ${
          listed
            ? html`<button
                class="session-menu-btn"
                type="button"
                aria-label=${`${channel.name} settings`}
                ${tip("Channel settings")}
                @click=${() => openContextDetail(channel.scopeId)}
              >
                ${icon(Settings2, 16)}
              </button>`
            : nothing
        }
        <button
          class="session-menu-btn"
          type="button"
          aria-label="Hide details"
          @click=${() => (browsing ? browseChannel(null) : showBotDetails(false))}
        >
          ${icon(X, 16)}
        </button>
      </span>
    </div>
    ${
      browsing
        ? html`<button class="bot-main-chat" type="button" @click=${() => void openChannel(channel)}>
            ${icon(MessagesSquare, 15)}<span>Open ${channel.kind === "channel" ? "channel" : "conversation"}</span>
          </button>`
        : nothing
    }
    ${
      waiting.length
        ? html`<p class="bot-details-attention">
            <span></span>${waiting.length} ${waiting.length === 1 ? "thing needs" : "things need"} you
          </p>`
        : nothing
    }
    ${
      bots.length
        ? html`<section class="bot-details-section">
            <h3>Bots here</h3>
            ${bots.map((entry) => botLine(entry, live))}
          </section>`
        : nothing
    }
    <section class="bot-details-section">
      <h3>
        Sessions<button
          class="channel-link"
          type="button"
          aria-label=${`New session in ${channel.name}`}
          ${tip("New session")}
          @click=${() => startNewChat(channel.scopeId, channel.name)}
        >
          ${icon(Plus, 14)}
        </button>
      </h3>
      ${rows.map((session) => sessionLine(session, bots, live))}
    </section>
    ${routinesTpl(found)} ${peopleTpl(people)} ${sharedTpl(channel, found)}
  `;
}

export function drawChannelDetails(host: HTMLElement, channel: Channel, live: ReadonlySet<string>): void {
  if (!botDetailsShown()) {
    host.hidden = true;
    return;
  }
  load(channel);
  host.dataset.root = "";
  host.hidden = false;
  render(detailsTpl(channel, live), host);
}

export function channelHeaderTpl(channel: Channel, live: ReadonlySet<string>): TemplateResult {
  const open = botDetailsShown();
  const bots = channelBots(channel, live);
  const people = channelPeople(channel);
  return html`<button
    class="pane-bot pane-channel"
    type="button"
    aria-label=${`${channel.name} details`}
    aria-expanded=${open ? "true" : "false"}
    aria-controls="bot-details"
    ${tip(open ? "Hide details" : "Show details")}
    @pointerdown=${(event: Event) => event.stopPropagation()}
    @click=${(event: Event) => {
      event.stopPropagation();
      showBotDetails(!open);
    }}
  >
    <span class="pane-channel-glyph">${channelGlyph(channel, 15)}</span>
    <span class="pane-bot-name"><span dir="auto">${channel.name}</span>${icon(ChevronRight, 12)}</span>
    ${
      bots.length
        ? html`<span class="pane-channel-chip"
            >${bots.slice(0, HEADER_BOTS).map((entry) => channelBotAvatar(entry, 18))}<span
              >${bots.length} ${bots.length === 1 ? "bot" : "bots"}</span
            ></span
          >`
        : nothing
    }
    ${
      people.length
        ? html`<span class="pane-channel-chip">${groupAvatarStackTpl(people)}<span>${people.length}</span></span>`
        : nothing
    }
  </button>`;
}
