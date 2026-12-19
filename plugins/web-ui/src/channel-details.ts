import "./channels.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { FileText, Lock, MessagesSquare, Plus, Rocket, Settings2 } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import {
  attentionTpl,
  botDetailsShown,
  detailsToggleTpl,
  detailsTopTpl,
  routineRowTpl,
  sessionRows,
  showBotDetails,
  waitingSessions,
} from "./bot-details";
import { BOT_STATE_LABELS } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import { channelBotAvatar, channelGlyph, openChannel, type Channel, type ChannelBot } from "./channels";
import { whenLabel } from "./chat-row";
import {
  contextsState,
  drawContexts,
  fetchScopeResources,
  openContextDetail,
  type ScopeResourcesView,
} from "./contexts";
import { fileContentUrl } from "./core-fetch";
import { cronNextFire } from "./cron-format";
import { UI_BASE } from "./deep-link";
import { previewFile } from "./file-open.ts";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import { chatRoom, onChatMembersChange, peopleNames, type ChatMember } from "./members";
import { rowIndicators } from "./session-list";
import { loadScopeSessions, openSession, renderList, sessionTitle, startNewChat } from "./sessions";
import { appState } from "./shell-state";
import { tip } from "./tooltip";

const HEADER_BOTS = 3;
const NAMED_PEOPLE = 4;
const LISTED_FILES = 4;

const resources = new Map<string, ScopeResourcesView>();
let loadedScope: string | null = null;
let loadError = "";
let watchingMembers = false;
let browsed: string | null = null;

export function resetChannelDetails(): void {
  resources.clear();
  loadedScope = null;
  loadError = "";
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
  loadError = "";
  const user = appState.me?.user;
  const current = (): boolean => loadedScope === scope && appState.me?.user === user;
  const failed = (source: string, fallback: string) => (error: unknown) => {
    reportHandledError(source, error);
    if (!current()) return;
    loadError = errMessage(error, fallback);
    renderList();
  };
  void fetchScopeResources(scope)
    .then((found) => {
      if (appState.me?.user !== user) return;
      resources.set(scope, found);
      if (current()) renderList();
    })
    .catch(failed("web:channel_resources", "Couldn't load what is shared here."));
  if (channel.sessionCount > channel.sessions.length)
    void loadScopeSessions(scope)
      .then(() => {
        if (current()) renderList();
      })
      .catch(failed("web:channel_sessions", "Couldn't load every session here."));
}

function channelPeople(channel: Channel): readonly ChatMember[] {
  return chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null)?.members ?? [];
}

function visibility(channel: Channel): string {
  if (channel.kind === "group") return "Only the people here";
  if (channel.isPrivate === undefined) return "";
  return channel.isPrivate ? "Private channel" : "Public channel";
}

function botLine(entry: ChannelBot, live: ReadonlySet<string>): TemplateResult {
  const busy =
    entry.sessions.find((session) => rowIndicators(session, live).working) ??
    waitingSessions(entry.sessions, live)[0] ??
    entry.sessions[0]!;
  const idle = entry.state === "resting" || entry.state === "scheduled";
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

function sharedTpl(channel: Channel, found: ScopeResourcesView | undefined): TemplateResult | typeof nothing {
  if (!found || (!found.files.length && !found.apps.length)) return nothing;
  const files = [...found.files].sort((a, b) => b.createdAt - a.createdAt);
  return html`<section class="bot-details-section">
    <h3>
      Shared
      here${
        files.length > LISTED_FILES
          ? html`<a class="channel-link" href=${`${UI_BASE}/files?scope=${encodeURIComponent(channel.scopeId)}`}>
              All ${files.length} files
            </a>`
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
    ${files.slice(0, LISTED_FILES).map((file) => {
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
  const people = channelPeople(channel);
  const found = resources.get(channel.scopeId);
  const browsing = browsedScope() === channel.scopeId;
  const routines = (found?.crons ?? [])
    .filter((cron) => cron.enabled && !cron.archived)
    .sort((a, b) => (cronNextFire(a) ?? Infinity) - (cronNextFire(b) ?? Infinity));
  return html`
    ${detailsTopTpl(
      html`<span class="channel-details-glyph">${channelGlyph(channel, 18)}</span>`,
      channel.name,
      html`${channel.isPrivate ? html`${icon(Lock, 11)}` : nothing}${[
        people.length ? `${people.length} people` : "",
        visibility(channel),
      ]
        .filter(Boolean)
        .join(" · ")}`,
      contextsState.list.some((context) => context.scopeId === channel.scopeId)
        ? html`<button
            class="session-menu-btn"
            type="button"
            aria-label=${`${channel.name} settings`}
            ${tip("Channel settings")}
            @click=${() => openContextDetail(channel.scopeId)}
          >
            ${icon(Settings2, 16)}
          </button>`
        : nothing,
      browsing ? () => browseChannel(null) : undefined,
    )}
    ${
      browsing
        ? html`<button class="bot-main-chat" type="button" @click=${() => void openChannel(channel)}>
            ${icon(MessagesSquare, 15)}<span>Open ${channel.kind === "channel" ? "channel" : "conversation"}</span>
          </button>`
        : nothing
    }
    ${attentionTpl(waitingSessions(channel.work, live).length)}
    ${
      channel.bots.length
        ? html`<section class="bot-details-section">
            <h3>Bots here</h3>
            ${channel.bots.map((entry) => botLine(entry, live))}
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
      ${sessionRows(channel.work, live, true)}
    </section>
    ${
      routines.length
        ? html`<section class="bot-details-section">
            <h3>Routines</h3>
            ${routines.map(routineRowTpl)}
          </section>`
        : nothing
    }
    ${peopleTpl(people)} ${sharedTpl(channel, found)}
    ${loadError ? html`<p class="status" role="alert">${loadError}</p>` : nothing}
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

export function channelHeaderTpl(channel: Channel): TemplateResult {
  const { bots } = channel;
  return detailsToggleTpl(
    channel.name,
    html`<span class="pane-channel-glyph">${channelGlyph(channel, 15)}</span>`,
    bots.length
      ? html`<span class="pane-channel-chip"
          >${bots.slice(0, HEADER_BOTS).map((entry) => channelBotAvatar(entry, 18))}<span
            >${bots.length} ${bots.length === 1 ? "bot" : "bots"}</span
          ></span
        >`
      : nothing,
  );
}
