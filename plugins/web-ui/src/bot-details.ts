import "./bot-details.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { ChevronDown, ChevronRight, Clock, Lock, MessagesSquare, Settings2, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { BOT_STATE_LABELS, botAvatarTpl, botState, STATE_RANK, type BotCron, type BotState } from "./bot-presence";
import { ROLE_LABELS, type PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import type { Conversation } from "./conv-types";
import { mainConversation } from "./conversations";
import { fetchSessionRow, type CoreSession } from "./core-bridge";
import { cronNextFire, cronRunSummary, describeSchedule } from "./cron-format";
import { cronTitle, fetchCrons, openCronById, type CronView } from "./crons";
import { switchView } from "./shell";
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
import { appState, botRailLayout, personasState } from "./shell-state";
import { focusedPaneConversation, singlePaneSessionId, splitState } from "./split";
import { tip } from "./tooltip";
import { brandMark, brandName } from "./ui";

import { MAIN_CHAT_TITLE, mainChatThreadRef, mainChatBot, PERSONAL_BOT, SHARED_BOT } from "../../chassis/src/main-chat";
import { startPrivateChat } from "./new-chat";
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

let opening: string | null = null;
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

export function railAvatar(bot: RailBot, size: number, state: BotState | null = null): TemplateResult {
  if (bot.persona) return botAvatarTpl(bot.persona, size, state);
  if (!document.documentElement.hasAttribute("data-brand-mark")) return botAvatarTpl({ id: PERSONAL_BOT }, size, state);
  return html`<span class="bot-avatar bot-contact-brand" data-state=${state ?? "none"} style=${`--bot-size:${size}px`}
    >${brandMark()}${state ? html`<span class="bot-presence" aria-hidden="true"></span>` : nothing}</span
  >`;
}

export function routinesOf(bot: RailBot): readonly BotCron[] {
  return (bot.key === PERSONAL_BOT ? personalRoutines : bot.persona?.crons) ?? [];
}

export function asksViewer(session: CoreSession): boolean {
  return session.type === "dm" || Boolean(session.approvals?.pending || session.subagents?.asking);
}

export function askedOnce(asking: readonly CoreSession[]): CoreSession[] {
  if (asking.length < 2) return [...asking];
  const parents = new Map(sessionsState.list.map((row) => [row.id, row.parentSessionId]));
  const above = new Map(
    asking.map((session) => {
      const ids = new Set<string>();
      for (let at = session.parentSessionId; at && at !== session.id && !ids.has(at); at = parents.get(at)) ids.add(at);
      return [session, ids] as const;
    }),
  );
  const asked = new Set(asking.map((session) => session.id));
  const listedBelow = new Map<string, number>();
  for (const session of asking)
    if (session.type !== "dm" && session.approvals?.pending)
      for (const id of above.get(session)!) listedBelow.set(id, (listedBelow.get(id) ?? 0) + 1);
  return asking.filter((session) => {
    if (session.type === "dm") return ![...above.get(session)!].some((id) => asked.has(id));
    return Boolean(session.approvals?.pending) || (session.subagents?.asking ?? 0) > (listedBelow.get(session.id) ?? 0);
  });
}

export function askingSessions(sessions: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return askedOnce(waitingSessions(sessions, live).filter(asksViewer));
}

export function railPresence(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): BotState {
  return botState(
    sessions.some((session) => rowIndicators(session, live).working || session.subagents?.running),
    waitingSessions(sessions, live).some(asksViewer),
    routinesOf(bot).some((cron) => cronNextFire(cron) !== null),
  );
}

export interface BotWork {
  bot: RailBot;
  state: BotState;
  sessions: CoreSession[];
  lead: CoreSession;
}

export function railBotOf(key: string, bots: readonly RailBot[] = railBots()): RailBot {
  const name = key === SHARED_BOT ? brandName() : "Bot";
  return bots.find((bot) => bot.key === key) ?? { key, persona: null, name };
}

export function botKeyIn(session: CoreSession): string {
  return session.personaId ?? (session.type === "dm" ? PERSONAL_BOT : SHARED_BOT);
}

export function botsOf(sessions: readonly CoreSession[], live: ReadonlySet<string>): BotWork[] {
  const bots = railBots();
  const grouped = new Map<string, CoreSession[]>();
  for (const session of sessions) {
    const key = botKeyIn(session);
    const group = grouped.get(key);
    if (group) group.push(session);
    else grouped.set(key, [session]);
  }
  return [...grouped]
    .map(([key, group]) => {
      const bot = railBotOf(key, bots);
      const waiting = waitingSessions(group, live);
      const lead =
        group.find((session) => rowIndicators(session, live).working) ??
        askedOnce(waiting.filter(asksViewer))[0] ??
        waiting[0] ??
        group[0]!;
      return { bot, state: railPresence(bot, group, live), sessions: group, lead };
    })
    .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || a.bot.name.localeCompare(b.bot.name));
}

export function botKeyOf(session: CoreSession, known: ReadonlySet<string>): string | null {
  const key = botKeyIn(session);
  return key === SHARED_BOT || (session.personaId && !known.has(key)) ? null : key;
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

export function botOpening(): boolean {
  return opening !== null;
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

export function detailsToggleTpl(name: string, lead: TemplateResult, tail: unknown = nothing): TemplateResult {
  return html`<button
    class="pane-bot"
    type="button"
    aria-label=${`${name} details`}
    aria-expanded=${detailsOpen ? "true" : "false"}
    aria-controls="bot-details"
    ${tip(detailsOpen ? "Hide details" : "Show details")}
    @pointerdown=${(e: Event) => e.stopPropagation()}
    @click=${(e: Event) => {
      e.stopPropagation();
      showBotDetails(!detailsOpen);
    }}
  >
    ${lead}
    <span class="pane-bot-name"><span dir="auto">${name}</span>${icon(ChevronRight, 12)}</span>${tail}
  </button>`;
}

export function botHeaderTpl(bot: RailBot): TemplateResult {
  return detailsToggleTpl(bot.name, railAvatar(bot, HEADER_AVATAR));
}

export async function openBot(bot: RailBot, replacing?: CoreSession): Promise<void> {
  if (opening) return;
  opening = bot.key;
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
    if (appState.me?.user !== user || opening !== bot.key || (replacing && !onlyChat(replacing))) return;
    await openSession(session, undefined, undefined, replacing ? "replace" : "push");
  } catch (error) {
    reportHandledError("web:open_bot_chat", error);
    openError = errMessage(error, `Couldn't open your chat with ${bot.name}.`);
  } finally {
    opening = null;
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

export function waitingSessions(sessions: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return sessions.filter((session) => {
    const ind = rowIndicators(session, live);
    return Boolean(session.id) && !ind.working && ind.awaiting;
  });
}

export function sessionRows(
  sessions: readonly CoreSession[],
  live: ReadonlySet<string>,
  inContext = false,
): TemplateResult[] {
  const waiting = new Set(waitingSessions(sessions, live).filter(asksViewer));
  return [...sessions]
    .sort((a, b) => Number(waiting.has(b)) - Number(waiting.has(a)) || activityOf(b) - activityOf(a))
    .map((session) => sessionRow(session, inContext));
}

export function attentionTpl(waiting: number): TemplateResult | typeof nothing {
  if (!waiting) return nothing;
  return html`<p class="bot-details-attention">
    <span></span>${waiting} ${waiting === 1 ? "thing needs" : "things need"} you
  </p>`;
}

function routineRowTpl(cron: BotCron): TemplateResult {
  return html`<div class="session-row">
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
  </div>`;
}

export function detailsTopTpl(
  lead: TemplateResult,
  name: string,
  role: unknown,
  action: unknown = nothing,
  hide: () => void = () => showBotDetails(false),
): TemplateResult {
  return html`<div class="bot-details-top">
    ${lead}
    <h2 dir="auto">
      <span class="bot-details-name">${name}</span>
      <span class="bot-details-role">${role}</span>
    </h2>
    <span class="bot-details-actions">
      ${action}
      <button class="session-menu-btn" type="button" aria-label="Hide details" @click=${hide}>${icon(X, 16)}</button>
    </span>
  </div>`;
}

function mainChatTpl(bot: RailBot, main: CoreSession | undefined, live: ReadonlySet<string>): TemplateResult {
  const current = main ? isActiveRow(main) : opening === bot.key;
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

export function loadPersonalRoutines(): void {
  const scope = appState.me?.personalScope;
  personalRoutines ??= [];
  void fetchCrons()
    .then(({ crons }) => {
      if (!scope || scope !== appState.me?.personalScope) return;
      personalRoutines = crons.filter((c) => !c.archived && c.ownerScopeId === scope);
      queueDraw();
    })
    .catch((error: unknown) => swallow("web-ui: load personal routines", error));
}

export function routineRowsTpl(routines: readonly BotCron[]): TemplateResult[] {
  return routines
    .filter((cron) => cron.enabled)
    .sort((a, b) => (cronNextFire(a) ?? Infinity) - (cronNextFire(b) ?? Infinity))
    .map(routineRowTpl);
}

function routinesTpl(bot: RailBot): TemplateResult | typeof nothing {
  if (!bot.persona && !personalRoutines) loadPersonalRoutines();
  const routines = routinesOf(bot).filter((cron) => cron.enabled);
  if (!routines.length) return nothing;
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
    ${routinesOpen ? routineRowsTpl(routines) : nothing}`;
}

export function showBotDetails(open: boolean): void {
  detailsOpen = open;
  renderList();
}

function detailsTpl(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): TemplateResult {
  const persona = bot.persona;
  const waiting = askingSessions(sessions, live);
  const main = mainChatOf(bot.key, sessions);
  const listed = sessions.filter(
    (session) =>
      session.id &&
      session !== main &&
      !session.archived &&
      (!session.parentSessionId || session.parentSessionId === main?.id),
  );
  const presence = railPresence(bot, sessions, live);
  return html`
    ${detailsTopTpl(
      railAvatar(bot, PANEL_AVATAR),
      bot.name,
      html`${persona ? ROLE_LABELS[persona.role] : html`${icon(Lock, 11)}Private to you`} ·
      ${BOT_STATE_LABELS[presence]}`,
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
        : nothing,
    )}
    ${attentionTpl(waiting.length)} ${mainChatTpl(bot, main, live)}
    ${
      listed.length
        ? html`<section class="bot-details-section">
            <h3>Sessions</h3>
            ${sessionRows(listed, live)}
          </section>`
        : nothing
    }
    ${botSessionFooter(bot.key)} ${routinesTpl(bot)}
  `;
}

export function syncBotDetails(bots: readonly RailBot[], sessionsOf: (key: string) => CoreSession[]): string | null {
  let key = opening;
  if (!key && appState.currentView === "chats")
    key = bots.find((bot) => sessionsOf(bot.key).some(isActiveRow))?.key ?? null;
  if (key && key !== PERSONAL_BOT) personalRoutines = null;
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
