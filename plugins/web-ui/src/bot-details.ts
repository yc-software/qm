import "./bot-details.css";
import type { Attachment } from "@earendil-works/pi-web-ui";
import { html, nothing, render, type TemplateResult } from "lit";
import { Clock, Lock, MessagesSquare, Pause, Settings2, X } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { wearPersona } from "./bot-chat";
import { BOT_STATE_LABELS, botAvatarTpl, type BotState } from "./bot-presence";
import { ROLE_LABELS, type PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import type { Conversation } from "./conv-types";
import { mainConversation } from "./conversations";
import {
  fetchSessionApprovals,
  fetchSessionRow,
  fetchTranscript,
  fetchUiState,
  itemsToMessages,
  messageText,
  putUiState,
  TAIL_TURNS,
  updateSession,
  watchSessionState,
  type CoreSession,
  type PendingApproval,
  type TranscriptPage,
} from "./core-bridge";
import { cronNextFire, cronRunSummary, describeSchedule } from "./cron-format";
import { cronTitle, openCronById } from "./crons";
import { botRailLayout, switchView } from "./shell";
import { icon } from "./icons";
import { sendInStartedChat, startPrivateChat } from "./new-chat";
import { viewPersona } from "./personas";
import { activityOf, rowIndicators } from "./session-list";
import {
  isActiveRow,
  liveThreads,
  loadSubagents,
  openConversationIds,
  openSession,
  renderList,
  rowLead,
  sessionRow,
  sessionsState,
  sessionTitle,
  startNewChat,
} from "./sessions";
import { descendantsOf } from "./subagent-activity";
import { appState, personasState } from "./shell-state";
import { focusedPaneConversation, splitState } from "./split";
import { tip } from "./tooltip";
import { brandMark, brandName } from "./ui";

export const PERSONAL_BOT = "personal";
const PRIMARY_THREADS_KEY = "bot-first-threads";
const PRIMARY_THREAD_TITLE = "Main chat";
const UPDATE_LOADS = 4;
const PANEL_AVATAR = 36;
const DAY_MS = 86_400_000;

export interface RailBot {
  key: string;
  persona: PersonaView | null;
  name: string;
}

interface Update {
  text: string;
  at: number;
}

let primaryThreads: Record<string, string> = {};
let primaryThreadsRequest: Promise<void> | null = null;
let opening: string | null = null;
let unstarted: { key: string; threadRef: string } | null = null;
let openError = "";
let detailsOpen = true;
let landed = false;
let drawQueued = false;
let updateQueue: CoreSession[] = [];
const updates = new Map<string, { stamp: string; update: Update | null }>();
const updateLoads = new Set<string>();
const approvals = new Map<string, { stamp: string; list: PendingApproval[] }>();
const approvalLoads = new Set<string>();
let subagentsShown: string | null = null;

watchSessionState((event) => {
  if (!botRailLayout()) return;
  const known = event?.state === "idle" && event.sessionId ? updates.get(event.sessionId) : undefined;
  if (!known) return;
  known.stamp = "";
  queueDraw();
});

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

export function railPresence(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): BotState {
  const marks = sessions.map((session) => rowIndicators(session, live));
  if (marks.some((ind) => !ind.working && ind.awaiting)) return "waiting";
  if (marks.some((ind) => ind.working)) return "working";
  return bot.persona?.crons?.some((cron) => cronNextFire(cron) !== null) ? "scheduled" : "resting";
}

export function botKeyOf(session: CoreSession, known: ReadonlySet<string>): string | null {
  if (session.personaId && known.has(session.personaId)) return session.personaId;
  return session.type === "dm" ? PERSONAL_BOT : null;
}

export function subagentsByBot(): Map<string, CoreSession[]> {
  const found = new Map<string, CoreSession[]>();
  for (const [key, id] of Object.entries(primaryThreads)) {
    const below = descendantsOf(sessionsState.list, id).map(({ session }) => session);
    if (below.length) found.set(key, below);
  }
  return found;
}

export function botAbout(bot: RailBot): string {
  return bot.persona ? (bot.persona.description ?? "") : privateNote();
}

function privateNote(): string {
  const surfaces = (appState.me?.chatSurfaces ?? []).map((surface) => surface.label);
  const own = `Your personal ${brandName()}. Everything here is private to you`;
  if (!surfaces.length) return `${own}.`;
  const listed = new Intl.ListFormat(undefined, { type: "conjunction" }).format(surfaces);
  return `${own}, including your direct messages with it on ${listed}.`;
}

function linkLabels(text: string): string {
  let out = "";
  let rest = text;
  for (;;) {
    const middle = rest.indexOf("](");
    const open = middle < 0 ? -1 : rest.lastIndexOf("[", middle);
    const close = middle < 0 ? -1 : rest.indexOf(")", middle);
    if (open < 0 || close < 0) return out + rest;
    out += rest.slice(0, open) + rest.slice(open + 1, middle);
    rest = rest.slice(close + 1);
  }
}

export function plainText(text: string): string {
  const flat = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  return linkLabels(flat).replaceAll("**", "").replaceAll("`", "");
}

export function dayLabel(at: number): string {
  const dayStart = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);
  const days = Math.round((dayStart(Date.now()) - dayStart(at)) / DAY_MS);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}

export function botOpenError(): string {
  return openError;
}

export function closeBotDetails(): void {
  const host = appState.botDetailsEl;
  if (host && !host.hidden) host.hidden = true;
}

export function resetBotRail(): void {
  closeBotDetails();
  primaryThreads = {};
  primaryThreadsRequest = null;
  opening = null;
  unstarted = null;
  openError = "";
  landed = false;
  updateQueue = [];
  updates.clear();
  approvals.clear();
  subagentsShown = null;
}

function queueDraw(): void {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    renderList();
  });
}

function loadPrimaryThreads(): Promise<void> {
  primaryThreadsRequest ??= fetchUiState(PRIMARY_THREADS_KEY).then((record) => {
    const stored = record.value && typeof record.value === "object" ? (record.value as Record<string, unknown>) : {};
    const known = Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    primaryThreads = { ...Object.fromEntries(known), ...primaryThreads };
    queueDraw();
  });
  return primaryThreadsRequest;
}

async function knownPrimary(botKey: string): Promise<CoreSession | null> {
  const id = primaryThreads[botKey];
  if (!id) return null;
  const row = sessionsState.list.find((session) => session.id === id) ?? (await fetchSessionRow({ id }));
  return row &&
    !row.archived &&
    row.type === "dm" &&
    row.scopeId === appState.me?.personalScope &&
    (row.personaId ?? PERSONAL_BOT) === botKey
    ? row
    : null;
}

async function startPrimary(bot: RailBot): Promise<CoreSession> {
  const session = await startPrivateChat();
  if (bot.persona) await wearPersona(session, bot.persona.id);
  const named = (await updateSession(session.id, { title: PRIMARY_THREAD_TITLE })).session;
  const result = await putUiState(PRIMARY_THREADS_KEY, { [bot.key]: session.id }, Date.now());
  if (!result.ok || !("sessionId" in result) || typeof result.sessionId !== "string")
    throw new Error("Could not save the main chat.");
  primaryThreads = { ...primaryThreads, [bot.key]: result.sessionId };
  if (result.sessionId !== session.id) {
    const existing = await knownPrimary(bot.key);
    if (!existing) throw new Error("The main chat is no longer available.");
    await updateSession(session.id, { archived: true });
    return existing;
  }
  return { ...session, ...named, ...(bot.persona ? { personaId: bot.persona.id } : {}) };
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

function holdForFirstMessage(key: string, chat: Conversation | null): void {
  const threadRef = chat?.state.threadRef;
  unstarted = threadRef ? { key, threadRef } : null;
}

function unstartedKey(): string | null {
  if (!unstarted) return null;
  return blankChat()?.state.threadRef === unstarted.threadRef ? unstarted.key : null;
}

export function unstartedMainChat(threadRef: string | null): RailBot | null {
  if (!unstarted || unstarted.threadRef !== threadRef || !botRailLayout()) return null;
  const key = unstarted.key;
  return railBots().find((bot) => bot.key === key) ?? null;
}

export async function sendInMainChat(bot: RailBot, text: string, attachments: Attachment[]): Promise<void> {
  const session = await startPrimary(bot);
  unstarted = null;
  await sendInStartedChat(session, text, attachments);
}

async function showMainChat(bot: RailBot): Promise<void> {
  await loadPrimaryThreads();
  const known = await knownPrimary(bot.key);
  if (known) await openSession(known);
  else holdForFirstMessage(bot.key, startNewChat());
}

export async function openBot(bot: RailBot): Promise<void> {
  if (opening) return;
  opening = bot.key;
  openError = "";
  detailsOpen = true;
  renderList();
  try {
    await showMainChat(bot);
  } catch (error) {
    reportHandledError("web:open_bot_chat", error);
    openError = errMessage(error, `Couldn't open your chat with ${bot.name}.`);
  } finally {
    opening = null;
    renderList();
  }
}

export async function landOnMainChat(): Promise<void> {
  if (landed || !botRailLayout() || !appState.me || !focusedChat()) return;
  landed = true;
  if (!blankChat()) return;
  try {
    await loadPrimaryThreads();
    const known = await knownPrimary(PERSONAL_BOT);
    if (!blankChat()) return;
    if (known) await openSession(known, undefined, undefined, "replace");
    else holdForFirstMessage(PERSONAL_BOT, blankChat());
  } catch (error) {
    swallow("web-ui: bot rail landing", error);
  }
}

function stampOf(session: CoreSession): string {
  return `${activityOf(session)}:${session.working ? "working" : "idle"}`;
}

function lastUpdateOf(page: TranscriptPage, fallbackAt: number): Update | null {
  let last: Update | null = null;
  for (const message of itemsToMessages(page.items)) {
    const text = messageText(message).trim();
    if ((message as { role: string }).role !== "assistant" || !text || "subagentMail" in message) continue;
    last = { text, at: (message as { timestamp?: number }).timestamp ?? fallbackAt };
  }
  return last;
}

function pumpUpdates(): void {
  while (updateLoads.size < UPDATE_LOADS && updateQueue.length) {
    const session = updateQueue.shift()!;
    const stamp = stampOf(session);
    updateLoads.add(session.id);
    void fetchTranscript(session.id, { tailTurns: TAIL_TURNS })
      .then(
        (page) => lastUpdateOf(page, activityOf(session)),
        (error: unknown) => {
          swallow("web-ui: bot rail transcript", error);
          return updates.get(session.id)?.update ?? null;
        },
      )
      .then((update) => {
        updates.set(session.id, { stamp, update });
        updateLoads.delete(session.id);
        pumpUpdates();
        queueDraw();
      });
  }
}

function updateFor(session: CoreSession): Update | null | undefined {
  if (!session.id) return null;
  const known = updates.get(session.id);
  const stale = known?.stamp !== stampOf(session);
  if (stale && !updateLoads.has(session.id) && !updateQueue.some((queued) => queued.id === session.id)) {
    updateQueue.push(session);
    pumpUpdates();
  }
  return known ? known.update : undefined;
}

export function latestUpdate(session: CoreSession): string | null | undefined {
  const update = updateFor(session);
  return update ? update.text : update;
}

export function mainChatOf(botKey: string, sessions: readonly CoreSession[]): CoreSession | undefined {
  const id = primaryThreads[botKey];
  return id ? sessions.find((session) => session.id === id) : undefined;
}

export function waitingAsk(session: CoreSession): string {
  const approval = approvalsFor(session)[0];
  const asked = updateFor(session);
  const ask = approval?.purpose?.trim() || approval?.summary?.trim();
  return ask || (asked ? plainText(asked.text) : sessionTitle(session));
}

function approvalsFor(session: CoreSession): PendingApproval[] {
  const stamp = stampOf(session);
  const known = approvals.get(session.id);
  if (known?.stamp !== stamp && !approvalLoads.has(session.id)) {
    approvalLoads.add(session.id);
    void fetchSessionApprovals(session.id).then((result) => {
      approvals.set(session.id, { stamp, list: result?.approvals ?? [] });
      approvalLoads.delete(session.id);
      queueDraw();
    });
  }
  return known?.list ?? [];
}

function waitingSessions(sessions: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return sessions.filter((session) => {
    const ind = rowIndicators(session, live);
    return Boolean(session.id) && !ind.working && ind.awaiting;
  });
}

function sessionRows(sessions: readonly CoreSession[], live: ReadonlySet<string>): TemplateResult[] {
  const waiting = new Set(waitingSessions(sessions, live));
  return [...sessions]
    .sort((a, b) => Number(waiting.has(b)) - Number(waiting.has(a)) || activityOf(b) - activityOf(a))
    .map((session) => sessionRow(session));
}

function mainChatTpl(bot: RailBot, main: CoreSession | undefined, live: ReadonlySet<string>): TemplateResult {
  const current = main ? isActiveRow(main) : unstartedKey() === bot.key;
  return html`<button
    class="bot-main-chat ${current ? "current" : ""}"
    type="button"
    aria-current=${current ? "page" : nothing}
    @click=${() => void openBot(bot)}
  >
    ${icon(MessagesSquare, 15)}<span>${PRIMARY_THREAD_TITLE}</span>${
      main ? rowLead(main, rowIndicators(main, live), false) : nothing
    }
  </button>`;
}

function routinesTpl(bot: RailBot): TemplateResult | typeof nothing {
  const routines = bot.persona?.crons;
  if (!routines?.length) return nothing;
  return html`<section class="bot-details-section">
    <h3>Routines</h3>
    ${[...routines]
      .sort((a, b) => Number(b.enabled) - Number(a.enabled))
      .map(
        (cron) =>
          html`<div class="session-row">
            <button
              type="button"
              class="session"
              ${tip(`${describeSchedule(cron.schedule)} · ${cron.enabled ? cronRunSummary(cron) : "Paused"}`)}
              @click=${() => {
        openCronById(cron.id);
        switchView("crons");
      }}
            >
              <span class="row-lead">${icon(cron.enabled ? Clock : Pause, 14)}</span>
              <span class="tl" dir="auto">${cronTitle(cron)}</span>
            </button>
          </div>`,
      )}
  </section>`;
}

function hideDetails(): void {
  detailsOpen = false;
  renderList();
}

function detailsTpl(bot: RailBot, sessions: readonly CoreSession[], live: ReadonlySet<string>): TemplateResult {
  const persona = bot.persona;
  const waiting = waitingSessions(sessions, live);
  const main = mainChatOf(bot.key, sessions);
  const work = sessions.filter(
    (session) =>
      session.id &&
      session !== main &&
      !session.archived &&
      (!session.parentSessionId || session.parentSessionId === main?.id),
  );
  if (main && main.id !== subagentsShown) {
    subagentsShown = main.id;
    void loadSubagents(main.id);
  }
  const presence = railPresence(bot, sessions, live);
  return html`
    <div class="bot-details-top">
      ${railAvatar(bot, PANEL_AVATAR, presence)}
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
        <button class="session-menu-btn" type="button" aria-label="Hide details" @click=${hideDetails}>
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
    ${
      work.length
        ? html`<section class="bot-details-section">
            <h3>Sessions</h3>
            ${sessionRows(work, live)}
          </section>`
        : nothing
    }
    ${routinesTpl(bot)}
  `;
}

export function syncBotDetails(bots: readonly RailBot[], sessionsOf: (key: string) => CoreSession[]): string | null {
  void loadPrimaryThreads();
  let key = opening ?? unstartedKey();
  if (!key && appState.currentView === "chats")
    key = bots.find((bot) => sessionsOf(bot.key).some(isActiveRow))?.key ?? null;
  const bot = bots.find((candidate) => candidate.key === key);
  const host = appState.botDetailsEl;
  if (!host || !bot || !detailsOpen) {
    closeBotDetails();
    return key;
  }
  host.hidden = false;
  render(detailsTpl(bot, sessionsOf(bot.key), liveThreads()), host);
  return key;
}
