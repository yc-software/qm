import "./activity.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { CircleHelp, Clock, CornerDownRight, History } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import {
  askedOnce,
  asksViewer,
  botsOf,
  loadPersonalRoutines,
  openBot,
  PERSONAL_BOT,
  railBotOf,
  railBots,
  routinesOf,
  waitingSessions,
  botKeyIn,
  type BotWork,
  type RailBot,
} from "./bot-details";
import { approvalAsk } from "./approval-call";
import { BOT_STATE_LABELS, botStatus, type BotCron, type BotState } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import { postAsker } from "./channel-timeline";
import { channelBotAvatar, channelOf, channelOthers, channelTitle, startsSessions } from "./channels";
import { liveTimer, plainText, syncLiveTimers, whenLabel } from "./chat-row";
import { ensureContexts, scopeCrumb } from "./contexts";
import {
  APPROVAL_GONE_MESSAGE,
  fetchSessionApprovals,
  resolveApproval,
  type CoreSession,
  type PendingApproval,
} from "./core-bridge";
import { describeSchedule, formatCronDateTime } from "./cron-format";
import { icon } from "./icons";
import { cronTitle, openCronById } from "./crons";
import { listGroupsTpl, listPageHeadTpl, listRowsTpl } from "./list-page";
import { fetchFacts, type Fact } from "./memory";
import { activityOf, recencyGroup, rowIndicators } from "./session-list";
import {
  liveThreads,
  moreConversations,
  needsYou,
  openSession,
  refreshSessions,
  replyPreviews,
  sessionTitle,
  showsUnread,
  shownSessions,
  watchAskingTrees,
} from "./sessions";
import { appState, botRailLayout } from "./shell-state";
import { renderSidebarTop, replacePanePreservingFocus, switchView } from "./shell";
import { avatarTpl, brandName } from "./ui";

type Filter = "all" | "needs" | "working" | "routines" | "memory";

const EMPTY: Record<Filter, string> = {
  all: "Nothing needs you, and no bot is working.",
  needs: "Nothing needs you.",
  working: "No bot is working.",
  routines: "No routines are coming up.",
  memory: "Nothing remembered today.",
};

interface BotRoutines {
  bot: RailBot;
  next: BotCron;
  at: number;
  more: number;
}

let filter: Filter = "all";
let facts: Fact[] = [];
let notice = "";
let host: HTMLElement | null = null;
let badge = 0;
const asks = new Map<string, { at: number; pending: PendingApproval[] | null }>();
const deciding = new Set<string>();

export function resetActivity(): void {
  host = null;
  filter = "all";
  facts = [];
  notice = "";
  badge = 0;
  asks.clear();
  deciding.clear();
}

function loadAsks(needs: readonly CoreSession[]): void {
  for (const session of needs) {
    const at = session.approvals?.pending ? session.approvals.latestAt : undefined;
    if (at === undefined || asks.get(session.id)?.at === at) continue;
    asks.set(session.id, { at, pending: null });
    void fetchSessionApprovals(session.id).then((found) => {
      if (asks.get(session.id)?.at !== at) return;
      asks.set(session.id, { at, pending: found?.approvals ?? [] });
      syncActivity();
    });
  }
}

function askOf(session: CoreSession): PendingApproval | undefined {
  const known = session.approvals?.pending ? asks.get(session.id) : undefined;
  const [ask, ...more] = known?.at === session.approvals?.latestAt ? (known?.pending ?? []) : [];
  return ask && !more.length && approvalAsk(ask) ? ask : undefined;
}

async function approve(session: CoreSession, ask: PendingApproval): Promise<void> {
  deciding.add(ask.requestId);
  notice = "";
  syncActivity();
  try {
    const submitted = await resolveApproval({ requestId: ask.requestId, approved: true });
    if (submitted.status === "gone") notice = APPROVAL_GONE_MESSAGE;
    asks.delete(session.id);
    await refreshSessions({ silent: true });
  } catch (error) {
    reportHandledError("web:activity_approve", error);
    notice = errMessage(error, "Could not send the approval.");
  }
  deciding.delete(ask.requestId);
  syncActivity();
}

function avatar(bot: RailBot, size: number, state: BotState = "resting"): TemplateResult {
  return channelBotAvatar({ bot, state }, size);
}

function sessionsNeedingYou(live: ReadonlySet<string>): CoreSession[] {
  const open = needsYou(shownSessions(), live);
  const asked = new Set(askedOnce(open.filter(asksViewer)));
  return open
    .filter((session) => asked.has(session) || (showsUnread(session) && !!session.mentions))
    .sort((a, b) => activityOf(b) - activityOf(a));
}

export function activityBadge(): number {
  return badge;
}

function botRoutines(): BotRoutines[] {
  return railBots()
    .flatMap((bot) => {
      const [next, ...later] = botStatus(bot.key, [], routinesOf(bot)).upcoming;
      return next ? [{ bot, next: next.cron, at: next.at, more: later.length }] : [];
    })
    .sort((a, b) => a.at - b.at);
}

function todaysFacts(): Fact[] {
  return facts.filter((fact) => recencyGroup(fact.createdAt) === "Today").sort((a, b) => b.createdAt - a.createdAt);
}

function placeOf(session: CoreSession): string {
  if (session.type === "dm") return "Private to you";
  return scopeCrumb(session.scopeId, session.channelName ?? null) ?? "Shared chat";
}

function needsRow(session: CoreSession): TemplateResult {
  const bot = railBotOf(botKeyIn(session));
  const mentioned = showsUnread(session) && session.mentions;
  const ask = askOf(session);
  const preview = ask ? approvalAsk(ask) : plainText(replyPreviews.get(session.id) ?? session.replyPreview ?? "");
  const mentions = `${session.mentions} ${session.mentions === 1 ? "mention" : "mentions"}`;
  const chat = session.type === "dm" ? undefined : channelOf(session, null);
  const [person, ...others] = !ask && mentioned && chat && !startsSessions(chat) ? channelOthers(chat) : [];
  let lead = `${bot.name} needs you`;
  if (ask) lead = `${bot.name} needs approval`;
  else if (person && chat) lead = channelTitle(chat);
  else if (mentioned) lead = mentions;
  const asker = postAsker(session);
  const open = (): void => void openSession(session);
  let where = `${sessionTitle(session)} · ${placeOf(session)}${asker ? ` · for ${asker}` : ""}`;
  if (person)
    where = `in a ${others.length ? "group chat" : "direct message"}${session.mentions === 1 ? "" : ` · ${mentions}`}`;
  return html`<div class="list-row activity-row">
    <button class="activity-open" type="button" @click=${open}>
      ${
        person
          ? avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })
          : avatar(bot, 36, "waiting")
      }
      <span class="activity-text">
        <span class="activity-line"
          ><i class="activity-dot" data-state=${ask || !mentioned ? "waiting" : "unread"}></i><b>${lead}</b
          ><span dir="auto">${where}</span></span
        >
        ${preview ? html`<span class="activity-preview" dir="auto">${preview}</span>` : nothing}
      </span>
    </button>
    ${
      ask
        ? html`<button
              class="btn primary"
              type="button"
              ?disabled=${deciding.has(ask.requestId)}
              aria-label=${`Approve: ${preview}`}
              @click=${() => void approve(session, ask)}
            >
              Approve</button
            ><button class="btn" type="button" @click=${open}>Open session</button>
            <pre class="activity-command" dir="auto">${ask.command}</pre>`
        : html`<span class="list-row-date">${whenLabel(activityOf(session))}</span>`
    }
  </div>`;
}

function workCard(entry: BotWork, live: ReadonlySet<string>): TemplateResult {
  const { lead } = entry;
  const busy = new Set([
    ...entry.sessions.filter((session) => rowIndicators(session, live).working),
    ...waitingSessions(entry.sessions, live),
  ]);
  const asker = postAsker(lead);
  return html`<article class="activity-card">
    <div class="activity-card-top">
      ${avatar(entry.bot, 40, "working")}
      <span class="activity-text">
        <b dir="auto">${entry.bot.name}</b>
        <span class="activity-line"
          ><span class="activity-state">${BOT_STATE_LABELS.working}</span
          ><span dir="auto">· ${sessionTitle(lead)}</span></span
        >
      </span>
      ${liveTimer(true, lead.workingSince ?? activityOf(lead))}
    </div>
    <p class="activity-where" dir="auto">
      ${icon(CornerDownRight, 13)}<span
        >${asker ? `For ${asker} in ` : ""}${placeOf(lead)}${
          busy.size > 1 ? ` · ${busy.size - 1} more ${busy.size === 2 ? "session" : "sessions"}` : ""
        }</span
      >
    </p>
    <div class="activity-card-links">
      <button class="link-button" type="button" @click=${() => void openSession(lead)}>Open session</button>
      ${
        entry.bot.persona || entry.bot.key === PERSONAL_BOT
          ? html`<button class="link-button" type="button" @click=${() => void openBot(entry.bot)}>Main chat</button>`
          : nothing
      }
    </div>
  </article>`;
}

function routineRow(entry: BotRoutines): TemplateResult {
  const cron = entry.next;
  return html`<button
    class="list-row activity-row"
    type="button"
    @click=${() => {
      openCronById(cron.id);
      switchView("crons");
    }}
  >
    ${avatar(entry.bot, 32)}
    <span class="activity-text">
      <span class="activity-line"
        ><b dir="auto">${cronTitle(cron)}</b
        ><span dir="auto"
          >${entry.bot.name} ·
          ${describeSchedule(cron.schedule)}${
            entry.more ? ` · ${entry.more} more ${entry.more === 1 ? "routine" : "routines"}` : ""
          }</span
        ></span
      >
    </span>
    <span class="list-row-date">${formatCronDateTime(entry.at, Date.now(), cron.schedule.timezone)}</span>
  </button>`;
}

function factRow(fact: Fact): TemplateResult {
  return html`<button class="list-row activity-row" type="button" @click=${() => switchView("memory")}>
    ${avatar(railBotOf(PERSONAL_BOT), 32)}
    <span class="activity-text">
      <span class="activity-line"><b>${brandName()} remembered</b></span>
      <span class="activity-preview" dir="auto">${fact.text}</span>
    </span>
    <span class="list-row-date">${whenLabel(fact.createdAt)}</span>
  </button>`;
}

function headingTpl(mark: unknown, label: string): TemplateResult {
  return html`<span class="activity-heading">${mark}<span>${label}</span></span>`;
}

function drawActivity(needs: readonly CoreSession[], live: ReadonlySet<string>): void {
  if (appState.currentView !== "activity" || !appState.mainEl) return;
  const work = botsOf(shownSessions(), live).filter((entry) => entry.state === "working");
  const upcoming = botRoutines();
  const remembered = todaysFacts();
  const tabs: Array<[Filter, string, number | null]> = [
    ["all", "All", null],
    ["needs", "Needs you", needs.length],
    ["working", "Working", work.length],
    ["routines", "Routines", upcoming.length],
    ["memory", "Memory", null],
  ];
  const shows = (group: Filter): boolean => filter === "all" || filter === group;
  if (shows("needs")) loadAsks(needs);
  const groups = [
    shows("needs") && needs.length
      ? {
          label: "Needs you",
          heading: headingTpl(icon(CircleHelp, 14), "Needs you"),
          body: listRowsTpl(needs.map(needsRow)),
        }
      : null,
    shows("working") && work.length
      ? {
          label: "Bots working now",
          heading: headingTpl(html`<i class="activity-dot" data-state="working"></i>`, "Bots working now"),
          body: html`<div class="activity-cards">${work.map((entry) => workCard(entry, live))}</div>`,
        }
      : null,
    shows("routines") && upcoming.length
      ? {
          label: "Routines coming up",
          heading: headingTpl(icon(Clock, 14), "Routines coming up"),
          body: listRowsTpl(upcoming.map(routineRow)),
        }
      : null,
    shows("memory") && remembered.length
      ? {
          label: "Earlier today",
          heading: headingTpl(icon(History, 14), "Earlier today"),
          body: listRowsTpl(remembered.map(factRow)),
        }
      : null,
  ].filter((group) => group !== null);
  if (!host || host.parentElement !== appState.mainEl) {
    host = document.createElement("div");
    host.className = "pane activity-pane";
    replacePanePreservingFocus(host);
  }
  render(
    html`${listPageHeadTpl({
        title: "Activity",
        subtitle: "What your bots and teammates need from you, and what every bot is doing right now.",
      })}
      <div class="activity-tabs" role="tablist" aria-label="Activity">
        ${tabs.map(
          ([value, label, count]) =>
            html`<button
              role="tab"
              type="button"
              aria-selected=${filter === value}
              class=${filter === value ? "active" : ""}
              @click=${() => {
                filter = value;
                syncActivity();
              }}
            >
              ${label}${count ? html`<span>${count}</span>` : nothing}
            </button>`,
        )}
      </div>
      ${notice ? html`<div class="status" role="alert">${notice}</div>` : nothing}
      ${groups.length ? listGroupsTpl(groups) : html`<div class="empty compact">${EMPTY[filter]}</div>`}
      ${shows("needs") ? moreConversations() : nothing}`,
    host,
  );
  syncLiveTimers();
}

export function syncActivity(): void {
  if (!botRailLayout()) return;
  const live = liveThreads();
  watchAskingTrees(
    shownSessions().flatMap((row) =>
      row.type !== "dm" && !row.parentSessionId && row.subagents?.asking ? [row.id] : [],
    ),
  );
  const needs = sessionsNeedingYou(live);
  if (needs.length !== badge) {
    badge = needs.length;
    renderSidebarTop();
  }
  drawActivity(needs, live);
}

export async function renderActivity(): Promise<void> {
  if (appState.currentView !== "activity") return;
  const seq = appState.viewRenderSeq;
  notice = "";
  syncActivity();
  loadPersonalRoutines();
  const [memory] = await Promise.allSettled([fetchFacts(), refreshSessions({ silent: true }), ensureContexts()]);
  if (seq !== appState.viewRenderSeq || appState.currentView !== "activity") return;
  if (memory.status === "fulfilled") facts = memory.value;
  else {
    reportHandledError("web:activity_memory", memory.reason);
    notice = errMessage(memory.reason, "Failed to load memory.");
  }
  syncActivity();
}
