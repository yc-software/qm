import "./bot-details.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { ChevronDown, ChevronRight, Clock, Lock, MessagesSquare, Plus, Settings2, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { startPersonaChat } from "./bot-chat";
import { BOT_STATE_LABELS, botAvatarTpl, botState, type BotState } from "./bot-presence";
import { ROLE_LABELS, type PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import type { Conversation } from "./conv-types";
import { mainConversation } from "./conversations";
import { fetchSessionRow, type CoreSession } from "./core-bridge";
import { cronNextFire, cronRunSummary, describeSchedule } from "./cron-format";
import { cronTitle, fetchCrons, openCronById, type CronView } from "./crons";
import { botRailLayout, switchView } from "./shell";
import { icon } from "./icons";
import { viewPersona } from "./personas";
import { activityOf, rowIndicators } from "./session-list";
import {
  botSessionFooter,
  isActiveRow,
  refreshTree,
  liveThreads,
  openConversationIds,
  openSession,
  renderList,
  rowLead,
  sessionRow,
  sessionsState,
} from "./sessions";
import { descendantsOf } from "./subagent-activity";
import { appState, personasState } from "./shell-state";
import { focusedPaneConversation, singlePaneSessionId, splitState } from "./split";
import { tip } from "./tooltip";
import { warmTranscripts } from "./transcript-cache";
import { brandMark, brandName } from "./ui";

import {
  MAIN_CHAT_TITLE,
  mainChatThreadRef,
  mainChatBot,
  PERSONAL_BOT,
  RECENT_BOT_SESSIONS,
} from "../../chassis/src/main-chat";
import { openStartedChat, startPrivateChat } from "./new-chat";
export { PERSONAL_BOT };
const PANEL_AVATAR = 36;
const HEADER_AVATAR = 30;
let personalRoutines: CronView[] | null = null;
let routinesOpen = false;

export interface RailBot {
  key: string;
  persona: PersonaView | null;
  name: string;
}

let opening: { bot: string; fresh: boolean } | null = null;
let openError = "";
let detailsOpen = true;
let displayedBot: RailBot | null = null;
let landed = false;
let drawQueued = false;
export function railBots(): RailBot[] {
  return [
    { key: PERSONAL_BOT, persona: null, name: brandName() },
    ...personasState.list.map((persona) => ({ key: persona.id, persona, name: persona.name })),
  ];
}

export function railAvatar(bot: RailBot, size: number): TemplateResult {
  if (bot.persona) return botAvatarTpl(bot.persona, size);
  if (!document.documentElement.hasAttribute("data-brand-mark")) return botAvatarTpl({ id: PERSONAL_BOT }, size);
  return html`<span class="bot-avatar bot-contact-brand" style=${`--bot-size:${size}px`}>${brandMark()}</span>`;
}

export function railPresence(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): BotState {
  return botState(
    sessions.some((session) => rowIndicators(session, live).working || session.subagents?.running),
    waitingSessions(sessions, live).length > 0,
    (bot.persona?.crons ?? (bot.persona ? [] : personalRoutines))?.some((cron) => cronNextFire(cron) !== null) === true,
  );
}

export function botKeyOf(session: CoreSession, known: ReadonlySet<string>): string | null {
  if (session.personaId) return known.has(session.personaId) ? session.personaId : null;
  return session.type === "dm" ? PERSONAL_BOT : null;
}

export function mainChatOf(botKey: string, sessions: readonly CoreSession[]): CoreSession | undefined {
  const user = appState.me?.user;
  return user
    ? sessions.find((s) => s.type === "dm" && !s.archived && s.threadRef === mainChatThreadRef(user, botKey))
    : undefined;
}

export function subagentsByBot(): Map<string, CoreSession[]> {
  const found = new Map<string, CoreSession[]>();
  const user = appState.me?.user;
  if (!user) return found;
  for (const row of sessionsState.list) {
    const key = mainChatBot(row.threadRef, user);
    if (!key || row.archived || row.type !== "dm" || (row.personaId ?? PERSONAL_BOT) !== key) continue;
    const children = descendantsOf(sessionsState.list, row.id)
      .map(({ session }) => session)
      .filter((s) => !s.archived);
    if (children.length) found.set(key, children);
  }
  return found;
}

export function privateNote(): string {
  const surfaces = (appState.me?.chatSurfaces ?? []).map((surface) => surface.label);
  const own = `Your personal ${brandName()}. Everything here is private to you`;
  if (!surfaces.length) return `${own}.`;
  const listed = new Intl.ListFormat(undefined, { type: "conjunction" }).format(surfaces);
  return `${own}, including your direct messages with it on ${listed}.`;
}

export function botOpenError(): string {
  return openError;
}

export function closeBotDetails(): void {
  displayedBot = null;
  const host = appState.botDetailsEl;
  if (host && !host.hidden) host.hidden = true;
}

export function resetBotRail(): void {
  closeBotDetails();
  detailsOpen = true;
  personalRoutines = null;
  routinesOpen = false;
  opening = null;
  openError = "";
  landed = false;
}

function queueDraw(): void {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    renderList();
  });
}

function focusedChat(): Conversation | null {
  if (appState.currentView !== "chats") return null;
  return splitState.active ? focusedPaneConversation() : mainConversation();
}

function blankChat(): Conversation | null {
  const chat = focusedChat();
  if (!chat || openConversationIds().length || chat.state.agent?.state.messages.length) return null;
  return chat;
}

function onlyChat(session: CoreSession): boolean {
  return (
    appState.currentView === "chats" &&
    (splitState.active ? singlePaneSessionId() === session.id : isActiveRow(session))
  );
}

export function returnToMainChat(session: CoreSession): boolean {
  if (!displayedBot || opening || !onlyChat(session) || mainChatBot(session.threadRef, appState.me?.user)) return false;
  void openBot(displayedBot, session);
  return true;
}

export function sessionBot(session: CoreSession): RailBot | undefined {
  if (!botRailLayout()) return undefined;
  const delegated = [...subagentsByBot()].find(([, rows]) => rows.some((row) => row.id === session.id))?.[0];
  const key = delegated ?? botKeyOf(session, new Set(personasState.list.map((persona) => persona.id)));
  return railBots().find((bot) => bot.key === key);
}

export const isMainChat = (session: CoreSession): boolean =>
  botRailLayout() && mainChatBot(session.threadRef, appState.me?.user) !== null;

export function botDetailsShown(): boolean {
  return detailsOpen;
}

export function botHeaderTpl(bot: RailBot): TemplateResult {
  return html`<button
    class="pane-bot"
    type="button"
    aria-label=${`${bot.name} details`}
    aria-expanded=${detailsOpen ? "true" : "false"}
    aria-controls="bot-details"
    ${tip(detailsOpen ? "Hide details" : "Show details")}
    @pointerdown=${(e: Event) => e.stopPropagation()}
    @click=${(e: Event) => {
      e.stopPropagation();
      setDetails(!detailsOpen);
    }}
  >
    ${railAvatar(bot, HEADER_AVATAR)}
    <span class="pane-bot-name"><span dir="auto">${bot.name}</span>${icon(ChevronRight, 12)}</span>
  </button>`;
}

export async function openBot(bot: RailBot, replacing?: CoreSession): Promise<void> {
  if (opening) return;
  opening = { bot: bot.key, fresh: false };
  openError = "";
  if (!replacing) {
    detailsOpen = true;
    routinesOpen = false;
  }
  renderList();
  try {
    const user = appState.me?.user;
    const current = mainChatOf(bot.key, sessionsState.list);
    const session =
      current?.canContinue && (current.personaId ?? PERSONAL_BOT) === bot.key
        ? current
        : await startPrivateChat(bot.key, true);
    if (appState.me?.user !== user || opening?.bot !== bot.key || (replacing && !onlyChat(replacing))) return;
    await openSession(session, undefined, undefined, replacing ? "replace" : "push");
  } catch (error) {
    reportHandledError("web:open_bot_chat", error);
    openError = errMessage(error, `Couldn't open your chat with ${bot.name}.`);
  } finally {
    opening = null;
    renderList();
  }
}

async function startSession(bot: RailBot): Promise<void> {
  if (opening) return;
  const started = (opening = { bot: bot.key, fresh: true });
  openError = "";
  renderList();
  try {
    const user = appState.me?.user;
    const session = await (bot.persona ? startPersonaChat(bot.persona.id) : startPrivateChat());
    if (appState.me?.user !== user || opening !== started) return;
    await openStartedChat(session);
  } catch (error) {
    reportHandledError("web:start_bot_session", error);
    openError = errMessage(error, `Couldn't start a session with ${bot.name}.`);
  } finally {
    if (opening === started) opening = null;
    renderList();
  }
}

export async function landOnMainChat(): Promise<void> {
  const user = appState.me?.user;
  if (landed || !botRailLayout() || !user || !blankChat()) return;
  landed = true;
  const initial = blankChat()?.state.threadRef;
  try {
    const known = await fetchSessionRow({ threadRef: mainChatThreadRef(user, PERSONAL_BOT) });
    if (known?.archived || known?.personaId) return;
    const main = known ?? (await startPrivateChat(PERSONAL_BOT));
    if (main.archived || main.type !== "dm" || main.scopeId !== appState.me?.personalScope) return;
    if (appState.me?.user === user && !opening && initial && blankChat()?.state.threadRef === initial)
      await openSession(main, undefined, undefined, "replace");
  } catch (error) {
    swallow("web-ui: open main chat", error);
  }
}

function waitingSessions(sessions: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return sessions.filter((session) => {
    const ind = rowIndicators(session, live);
    return Boolean(session.id) && !ind.working && ind.awaiting;
  });
}

function sessionRows(sessions: readonly CoreSession[], live: ReadonlySet<string>): TemplateResult[] {
  const waiting = new Set(waitingSessions(sessions, live));
  return sessions
    .toSorted((a, b) => Number(waiting.has(b)) - Number(waiting.has(a)))
    .map((session) => sessionRow(session));
}

function mainChatTpl(bot: RailBot, main: CoreSession | undefined, live: ReadonlySet<string>): TemplateResult {
  const current = main ? isActiveRow(main) : opening?.bot === bot.key && !opening.fresh;
  return html`<button
    class="bot-main-chat ${current ? "current" : ""}"
    type="button"
    aria-current=${current ? "page" : nothing}
    @click=${() => void openBot(bot)}
  >
    ${icon(MessagesSquare, 15)}<span>${MAIN_CHAT_TITLE}</span>${
      main ? rowLead(main, rowIndicators(main, live), false) : nothing
    }
  </button>`;
}

function routinesTpl(bot: RailBot): TemplateResult | typeof nothing {
  if (!bot.persona && !personalRoutines) {
    const scope = appState.me?.personalScope;
    personalRoutines = [];
    void fetchCrons()
      .then(({ crons }) => {
        if (!scope || scope !== appState.me?.personalScope) return;
        personalRoutines = crons.filter((c) => !c.archived && c.ownerScopeId === scope);
        queueDraw();
      })
      .catch((error: unknown) => swallow("web-ui: load personal routines", error));
  }
  const routines = (bot.persona ? bot.persona.crons : personalRoutines)?.filter((cron) => cron.enabled);
  if (!routines?.length) return nothing;
  return html`<button
      class="archived-toggle"
      type="button"
      aria-expanded=${routinesOpen ? "true" : "false"}
      @click=${() => {
        routinesOpen = !routinesOpen;
        renderList();
      }}
    >
      ${icon(routinesOpen ? ChevronDown : ChevronRight, 14)}<span>Routines</span
      ><span class="archived-count">${routines.length}</span>
    </button>
    ${
      routinesOpen
        ? routines
            .sort((a, b) => (cronNextFire(a) ?? Infinity) - (cronNextFire(b) ?? Infinity))
            .map(
              (cron) =>
                html`<div class="session-row">
                  <button
                    type="button"
                    class="session"
                    ${tip(`${describeSchedule(cron.schedule)} · ${cronRunSummary(cron)}`)}
                    @click=${() => {
                      openCronById(cron.id);
                      switchView("crons");
                    }}
                  >
                    <span class="row-lead">${icon(Clock, 14)}</span>
                    <span class="tl" dir="auto">${cronTitle(cron)}</span>
                  </button>
                </div>`,
            )
        : nothing
    }`;
}

function setDetails(open: boolean): void {
  detailsOpen = open;
  renderList();
}

function detailsTpl(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): TemplateResult {
  const persona = bot.persona;
  const waiting = waitingSessions(sessions, live);
  const main = mainChatOf(bot.key, sessions);
  const listed = sessions.filter(
    (session) =>
      session.id &&
      session !== main &&
      !session.archived &&
      (!session.parentSessionId || session.parentSessionId === main?.id),
  );
  listed.sort((a, b) => activityOf(b) - activityOf(a));
  void warmTranscripts(listed.slice(0, RECENT_BOT_SESSIONS).map((s) => s.id));
  const presence = railPresence(bot, sessions, live);
  return html`
    <div class="bot-details-top">
      ${railAvatar(bot, PANEL_AVATAR)}
      <h2 dir="auto">
        <span class="bot-details-name">${bot.name}</span>
        <span class="bot-details-role"
          >${persona ? ROLE_LABELS[persona.role] : html`${icon(Lock, 11)}Private to you`} ·
          ${BOT_STATE_LABELS[presence]}</span
        >
      </h2>
      <span class="bot-details-actions">
        ${
          persona
            ? html`<button
                class="session-menu-btn"
                type="button"
                aria-label=${`${bot.name} settings`}
                ${tip("Bot settings")}
                @click=${() => viewPersona(persona.id)}
              >
                ${icon(Settings2, 16)}
              </button>`
            : nothing
        }
        <button class="session-menu-btn" type="button" aria-label="Hide details" @click=${() => setDetails(false)}>
          ${icon(X, 16)}
        </button>
      </span>
    </div>
    ${
      waiting.length
        ? html`<p class="bot-details-attention">
            <span></span>${waiting.length} ${waiting.length === 1 ? "thing needs" : "things need"} you
          </p>`
        : nothing
    }
    ${mainChatTpl(bot, main, live)}
    <section class="bot-details-section">
      <div class="bot-details-heading">
        <h3>Sessions</h3>
        <button
          class="session-menu-btn"
          type="button"
          aria-label=${`New session with ${bot.name}`}
          ?disabled=${opening !== null}
          ${tip("New session")}
          @click=${() => void startSession(bot)}
        >
          ${icon(Plus, 16)}
        </button>
      </div>
      ${sessionRows(listed, live)}
    </section>
    ${botSessionFooter(bot.key)} ${routinesTpl(bot)}
  `;
}

export function syncBotDetails(bots: readonly RailBot[], sessionsOf: (key: string) => CoreSession[]): string | null {
  let key = opening?.bot ?? null;
  if (!key && appState.currentView === "chats")
    key = bots.find((bot) => sessionsOf(bot.key).some(isActiveRow))?.key ?? null;
  if (key !== PERSONAL_BOT) personalRoutines = null;
  const bot = bots.find((candidate) => candidate.key === key);
  const host = appState.botDetailsEl;
  if (!host || !bot || !detailsOpen) {
    closeBotDetails();
    return key;
  }
  const root = mainChatOf(bot.key, sessionsOf(bot.key))?.id;
  if (!opening && root && root !== host.dataset.root && !openConversationIds().includes(root)) refreshTree(root);
  displayedBot = bot;
  host.dataset.root = root ?? "";
  host.hidden = false;
  render(detailsTpl(bot, sessionsOf(bot.key), liveThreads()), host);
  return key;
}
