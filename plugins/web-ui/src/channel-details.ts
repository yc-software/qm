import "./channels.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { FileText, Lock, MessagesSquare, Plus, Rocket, Settings2, Users } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { openPersonaChat } from "./bot-chat";
import {
  asksViewer,
  attentionTpl,
  botDetailsShown,
  detailsToggleTpl,
  detailsTopTpl,
  railBotOf,
  routineRowsTpl,
  sessionRows,
  showBotDetails,
  waitingSessions,
  type BotWork,
  type RailBot,
} from "./bot-details";
import { credentialExposureMessage, exposureConfirmTpl, updatePersonaAccess } from "./bot-pickers";
import { BOT_STATE_LABELS } from "./bot-presence";
import { canSharePersona } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import { channelBotAvatar, channelGlyph, openChannel, startsSessions, type Channel } from "./channels";
import { whenLabel } from "./chat-row";
import {
  contextsState,
  drawContexts,
  fetchScopeResources,
  openContextDetail,
  type ScopeResourcesView,
} from "./contexts";
import type { CoreSession } from "./core-bridge";
import { fileContentUrl } from "./core-fetch";
import { UI_BASE } from "./deep-link";
import { previewFile } from "./file-open.ts";
import { pickFiles, uploadFile } from "./file-upload";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import {
  chatRoom,
  onChatMembersChange,
  openMembersDialog,
  peopleNames,
  type ChatMember,
  type ChatRoom,
} from "./members";
import { fetchPersona } from "./personas";
import { loadScopeBots, openSession, renderList, scopeSessionFooter, sessionTitle, startNewChat } from "./sessions";
import { appState, personasState } from "./shell-state";
import { rowIndicators } from "./session-list";
import { samePrincipal } from "./speaker-layout";
import { tip } from "./tooltip";

const HEADER_BOTS = 3;
const NAMED_PEOPLE = 4;
const LISTED_FILES = 4;

const resources = new Map<string, ScopeResourcesView>();
let loadedScope: string | null = null;
let loadError = "";
let watchingMembers = false;
let browsed: string | null = null;
type Adding = { scope: string; busy: boolean; confirm: { id: string; message: string } | null };
let adding: Adding | null = null;

export function resetChannelDetails(): void {
  resources.clear();
  loadedScope = null;
  loadError = "";
  browsed = null;
  adding = null;
}

export function channelResources(scopeId: string): ScopeResourcesView | undefined {
  return resources.get(scopeId);
}

export function channelLoadError(scopeId: string): string {
  return loadedScope === scopeId ? loadError : "";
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
  adding = null;
  void loadResources(scope).catch(failed(scope, "web:channel_resources", "Couldn't load what is shared here."));
  void loadScopeBots(scope)
    .then(() => {
      if (loadedScope === scope) renderList();
    })
    .catch(failed(scope, "web:channel_bots", "Couldn't load every bot here."));
}

function askingCount(work: readonly CoreSession[], live: ReadonlySet<string>): number {
  const asking = waitingSessions(work, live).filter(asksViewer);
  return asking.filter((session) => {
    if (session.type === "dm" || session.approvals?.pending) return true;
    const listed = asking.filter((child) => child.parentSessionId === session.id).length;
    return (session.subagents?.asking ?? 0) > listed;
  }).length;
}

function failed(scope: string, source: string, fallback: string): (error: unknown) => void {
  const user = appState.me?.user;
  return (error) => {
    reportHandledError(source, error);
    if (loadedScope !== scope || appState.me?.user !== user) return;
    loadError = errMessage(error, fallback);
    renderList();
  };
}

async function loadResources(scope: string): Promise<void> {
  const user = appState.me?.user;
  const found = await fetchScopeResources(scope);
  if (appState.me?.user !== user) return;
  resources.set(scope, found);
  if (loadedScope === scope) renderList();
}

async function addBot(scope: string, personaId: string, confirmed = false): Promise<void> {
  adding = { scope, busy: true, confirm: null };
  loadError = "";
  renderList();
  let next: Adding | null = null;
  try {
    await updatePersonaAccess(
      personaId,
      fetchPersona,
      (access) =>
        access.some((grant) => grant.scopeId === scope) ? null : [...access, { scopeId: scope, role: "read" as const }],
      confirmed,
    );
    await loadResources(scope);
  } catch (error) {
    const message = credentialExposureMessage(error);
    if (message) next = { scope, busy: false, confirm: { id: personaId, message } };
    else failed(scope, "web:channel_add_bot", "Couldn't add that bot.")(error);
  }
  if (adding?.scope !== scope) return;
  adding = next;
  renderList();
}

async function addChannelFiles(scope: string, files: readonly File[]): Promise<void> {
  loadError = "";
  const sent = await Promise.allSettled(files.map((file) => uploadFile(file, scope)));
  for (const upload of sent)
    if (upload.status === "rejected") failed(scope, "web:channel_add_file", "Couldn't add that file.")(upload.reason);
  await loadResources(scope).catch(failed(scope, "web:channel_resources", "Couldn't load what is shared here."));
}

export function pickChannelFiles(scope: string): void {
  pickFiles((files) => void addChannelFiles(scope, files));
}

function channelRoom(channel: Channel): ChatRoom | null {
  return chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null);
}

function madeBy(bot: RailBot, people: readonly ChatMember[]): string {
  const maker = people.find((person) => samePrincipal(person.principalId, bot.persona?.createdBy));
  return maker && !samePrincipal(maker.principalId, appState.me?.user) ? maker.displayName.split(" ")[0]! : "";
}

function botNameTpl(bot: RailBot, people: readonly ChatMember[]): TemplateResult {
  const maker = madeBy(bot, people);
  return html`<span class="tl" dir="auto"
    >${bot.name}${maker ? html` <span class="channel-line-by">by ${maker}</span>` : nothing}</span
  >`;
}

function sharedBots(channel: Channel, found: ScopeResourcesView | undefined): RailBot[] {
  const listed = new Set(channel.bots.map((entry) => entry.bot.key));
  return (found?.bots ?? [])
    .filter((bot) => !listed.has(bot.id))
    .map((bot) => {
      const known = railBotOf(bot.id);
      return known.persona ? known : { ...known, name: bot.name };
    });
}

function visibility(channel: Channel): string {
  if (channel.kind === "group") return "Only the people here";
  if (channel.isPrivate === undefined) return "";
  return channel.isPrivate ? "Private channel" : "Public channel";
}

function botLine(entry: BotWork, people: readonly ChatMember[], live: ReadonlySet<string>): TemplateResult {
  const quiet = entry.state === "resting" || entry.state === "scheduled";
  const blocked = quiet && rowIndicators(entry.lead, live).awaiting;
  const idle = quiet && !blocked;
  const label = blocked ? "Waiting on someone" : BOT_STATE_LABELS[entry.state];
  return html`<button
    class="channel-line"
    type="button"
    aria-label=${`${entry.bot.name}, ${label}, ${sessionTitle(entry.lead)}`}
    @click=${() => void openSession(entry.lead)}
  >
    ${channelBotAvatar(entry, 30)}
    <span class="channel-line-text">
      ${botNameTpl(entry.bot, people)}
      <span class="channel-line-sub" dir="auto"
        >${idle ? nothing : html`<b data-state=${entry.state}>${label}</b> · `}${sessionTitle(entry.lead)}</span
      >
    </span>
  </button>`;
}

function rowTpl(lead: TemplateResult, title: string, when: unknown, href?: string, open?: (e: MouseEvent) => void) {
  const body = html`<span class="row-lead">${lead}</span><span class="tl" dir="auto">${title}</span
    ><span class="row-when">${when}</span>`;
  return html`<div class="session-row">
    ${
      href
        ? html`<a class="session" href=${href} target="_blank" rel="noreferrer" @click=${open}>${body}</a>`
        : html`<span class="session channel-static">${body}</span>`
    }
  </div>`;
}

function sharedTpl(channel: Channel, found: ScopeResourcesView | undefined): TemplateResult | typeof nothing {
  if (!found) return nothing;
  const files = [...found.files].sort((a, b) => b.createdAt - a.createdAt);
  return html`<section class="bot-details-section">
    <h3>
      Shared here
      <span class="channel-head-actions"
        >${
          files.length > LISTED_FILES
            ? html`<a class="link-button" href=${`${UI_BASE}/files?scope=${encodeURIComponent(channel.scopeId)}`}>
                All ${files.length} files
              </a>`
            : nothing
        }<button class="link-button" type="button" @click=${() => pickChannelFiles(channel.scopeId)}>
          Add a file
        </button></span
      >
    </h3>
    ${found.apps.map((app) => rowTpl(icon(Rocket, 14), app.name, "app"))}
    ${files.slice(0, LISTED_FILES).map((file) => {
      const url = fileContentUrl(file.id, file.name);
      return file.openable
        ? rowTpl(icon(FileText, 14), file.name, whenLabel(file.createdAt), url, (event) =>
            previewFile(event, file.name, url, file.mimetype),
          )
        : rowTpl(icon(FileText, 14), file.name, whenLabel(file.createdAt));
    })}
  </section>`;
}

function peopleTpl(channel: Channel, room: ChatRoom | null): TemplateResult | typeof nothing {
  const people = room?.members ?? [];
  if (!people.length) return nothing;
  const named = people.slice(0, NAMED_PEOPLE).map((person) => ({ displayName: person.displayName.split(" ")[0]! }));
  const rest = people.length - named.length;
  const chat = { sessionId: channel.sessions[0]?.id ?? null, title: channel.name };
  return html`<section class="bot-details-section">
    <h3>
      People${
        room?.canAdd
          ? html`<button class="link-button" type="button" @click=${() => openMembersDialog(channel.scopeId, chat)}>
              Invite people
            </button>`
          : nothing
      }
    </h3>
    <div class="session-row">
      <span class="session channel-static"
        ><span class="row-lead">${icon(Users, 14)}</span
        ><span class="tl" dir="auto">${peopleNames(named)}${rest > 0 ? ` +${rest}` : ""}</span
        >${groupAvatarStackTpl(people)}</span
      >
    </div>
  </section>`;
}

function sharedBotLine(channel: Channel, bot: RailBot, people: readonly ChatMember[]): TemplateResult {
  const scope = channel.scopeId;
  const face = html`${channelBotAvatar({ bot, state: "resting" }, 30)}`;
  if (!startsSessions(channel))
    return html`<div class="channel-line channel-static">
      ${face}<span class="channel-line-text">${botNameTpl(bot, people)}</span>
    </div>`;
  return html`<button
    class="channel-line"
    type="button"
    aria-label=${`Start a session with ${bot.name}`}
    @click=${() =>
      void openPersonaChat(bot.key, "", scope).catch(failed(scope, "web:channel_bot_session", "Couldn't start that."))}
  >
    ${face}
    <span class="channel-line-text">
      ${botNameTpl(bot, people)}
      <span class="channel-line-sub">Start a session</span>
    </span>
  </button>`;
}

function addBotTpl(scope: string, choices: readonly RailBot[]): TemplateResult | typeof nothing {
  if (adding?.scope !== scope) return nothing;
  const { busy, confirm } = adding;
  if (confirm)
    return exposureConfirmTpl(
      confirm.message,
      busy,
      "Add anyway",
      () => void addBot(scope, confirm.id, true),
      () => {
        adding = null;
        renderList();
      },
    );
  return html`${choices.map(
    (bot) =>
      html`<button
        class="channel-line"
        type="button"
        ?disabled=${busy}
        aria-label=${`Add ${bot.name}`}
        @click=${() => void addBot(scope, bot.key)}
      >
        ${channelBotAvatar({ bot, state: "resting" }, 30)}
        <span class="channel-line-text"
          ><span class="tl" dir="auto">Add ${bot.name}</span
          ><span class="channel-line-sub">Everyone here can use it</span></span
        >${icon(Plus, 14)}
      </button>`,
  )}`;
}

function botsTpl(
  channel: Channel,
  found: ScopeResourcesView | undefined,
  people: readonly ChatMember[],
  live: ReadonlySet<string>,
) {
  const shared = sharedBots(channel, found);
  const here = new Set(found?.bots.map((bot) => bot.id));
  const choices =
    found && startsSessions(channel)
      ? personasState.list
          .filter((persona) => canSharePersona(persona.role) && !here.has(persona.id))
          .map((persona) => railBotOf(persona.id))
      : [];
  if (!channel.bots.length && !shared.length && !choices.length) return nothing;
  return html`<section class="bot-details-section">
    <h3>
      Bots
      here${
        choices.length
          ? html`<button
              class="link-button"
              type="button"
              aria-expanded=${adding?.scope === channel.scopeId ? "true" : "false"}
              @click=${() => {
                adding =
                  adding?.scope === channel.scopeId ? null : { scope: channel.scopeId, busy: false, confirm: null };
                renderList();
              }}
            >
              Add a bot
            </button>`
          : nothing
      }
    </h3>
    ${addBotTpl(channel.scopeId, choices)} ${channel.bots.map((entry) => botLine(entry, people, live))}
    ${shared.map((bot) => sharedBotLine(channel, bot, people))}
  </section>`;
}

function detailsTpl(channel: Channel, live: ReadonlySet<string>): TemplateResult {
  const room = channelRoom(channel);
  const people = room?.members ?? [];
  const found = resources.get(channel.scopeId);
  const browsing = browsedScope() === channel.scopeId;
  const routines = routineRowsTpl((found?.crons ?? []).filter((cron) => !cron.archived));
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
    ${attentionTpl(askingCount(channel.work, live))} ${botsTpl(channel, found, people, live)}
    <section class="bot-details-section">
      <h3>
        Sessions${
          startsSessions(channel)
            ? html`<button
                class="session-menu-btn"
                type="button"
                aria-label=${`New session in ${channel.name}`}
                ${tip("New session")}
                @click=${() => startNewChat(channel.scopeId, channel.name)}
              >
                ${icon(Plus, 14)}
              </button>`
            : nothing
        }
      </h3>
      ${sessionRows(channel.work, live, true)} ${scopeSessionFooter(channel.scopeId)}
    </section>
    ${
      routines.length
        ? html`<section class="bot-details-section">
            <h3>Routines</h3>
            ${routines}
          </section>`
        : nothing
    }
    ${peopleTpl(channel, room)} ${sharedTpl(channel, found)}
    ${loadError ? html`<p class="status" role="alert">${loadError}</p>` : nothing}
  `;
}

export function drawChannelDetails(host: HTMLElement, channel: Channel, live: ReadonlySet<string>): void {
  load(channel);
  if (!botDetailsShown()) {
    host.hidden = true;
    return;
  }
  host.dataset.root = "";
  host.hidden = false;
  render(detailsTpl(channel, live), host);
}

function headerBots(channel: Channel): Array<Pick<BotWork, "bot" | "state">> {
  const shared = sharedBots(channel, resources.get(channel.scopeId));
  return [...channel.bots, ...shared.map((bot) => ({ bot, state: "resting" as const }))];
}

export function channelHeaderKey(channel: Channel): string {
  return `${channel.name}|${headerBots(channel)
    .map((entry) => `${entry.bot.key}:${entry.state}`)
    .join(",")}`;
}

export function channelHeaderTpl(channel: Channel): TemplateResult {
  const bots = headerBots(channel);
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
