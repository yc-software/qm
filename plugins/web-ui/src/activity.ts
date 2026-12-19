import "./activity.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Inbox } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { openBot, PERSONAL_BOT, railAvatar, railBots, type RailBot } from "./bot-details";
import { BOT_STATE_LABELS, botAvatarTpl, type BotState } from "./bot-presence";
import { liveTimer, plainText, syncLiveTimers, whenLabel } from "./chat-row";
import { contextsState, ensureContexts, scopeCrumb } from "./contexts";
import type { CoreSession } from "./core-bridge";
import { api } from "./core-fetch";
import { cronNextFire, describeSchedule, formatCronDateTime } from "./cron-format";
import { cronTitle, fetchCrons, openCronById, type CronView } from "./crons";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listGroupsTpl, listPageHeadTpl, listRowsTpl } from "./list-page";
import { activityOf, rowIndicators } from "./session-list";
import {
  liveThreads,
  openSession,
  refreshSessions,
  replyPreviews,
  sessionsState,
  sessionTitle,
  showsUnread,
} from "./sessions";
import { appState, personasState } from "./shell-state";
import { replacePanePreservingFocus, switchView } from "./shell";
import { tip } from "./tooltip";
import { brandName } from "./ui";

type Filter = "all" | "needs" | "working" | "routines" | "memory";

interface Fact {
  id: string;
  text: string;
  createdAt: number;
}

interface BotWork {
  bot: RailBot;
  working: CoreSession[];
  waiting: CoreSession[];
}

interface BotRoutines {
  bot: RailBot;
  next: CronView;
  at: number;
  more: number;
}

let filter: Filter = "all";
let routines: CronView[] = [];
let facts: Fact[] = [];
let notice = "";

export function resetActivity(): void {
  filter = "all";
  routines = [];
  facts = [];
  notice = "";
}

function botOf(key: string): RailBot {
  return railBots().find((bot) => bot.key === key) ?? { key, persona: null, name: "Bot" };
}

function avatar(bot: RailBot, size: number, state: BotState | null = null): TemplateResult {
  if (bot.persona || bot.key === PERSONAL_BOT) return railAvatar(bot, size, state);
  return botAvatarTpl({ id: bot.key }, size, state);
}

function liveSessions(): CoreSession[] {
  return sessionsState.list.filter((session) => session.id && !session.archived);
}

export function sessionsNeedingYou(live: ReadonlySet<string> = liveThreads()): CoreSession[] {
  return liveSessions()
    .filter((session) => {
      if (showsUnread(session) && session.mentions) return true;
      return Boolean(session.awaitingInput) && !rowIndicators(session, live).working;
    })
    .sort((a, b) => activityOf(b) - activityOf(a));
}

export function activityNavRow(active: boolean, collapsed: boolean): TemplateResult {
  const needs = sessionsNeedingYou().length;
  return html`<a
    class="navrow activity-nav ${active ? "active" : ""}"
    href=${deepLinkPath(UI_BASE, "activity", null)}
    data-view="activity"
    aria-label=${needs ? `Activity, ${needs} waiting on you` : "Activity"}
    ${tip(collapsed ? "Activity" : "")}
  >
    ${icon(Inbox, 17)}<span>Activity</span>${needs ? html`<span class="nav-badge">${needs}</span>` : nothing}
  </a>`;
}

function botWork(live: ReadonlySet<string>): BotWork[] {
  const found = new Map<string, BotWork>();
  for (const session of liveSessions()) {
    const mark = rowIndicators(session, live);
    const waiting = Boolean(session.awaitingInput) && !mark.working;
    if (!mark.working && !waiting) continue;
    const key = session.personaId ?? PERSONAL_BOT;
    let entry = found.get(key);
    if (!entry) {
      entry = { bot: botOf(key), working: [], waiting: [] };
      found.set(key, entry);
    }
    (mark.working ? entry.working : entry.waiting).push(session);
  }
  return [...found.values()].sort(
    (a, b) => Number(b.working.length > 0) - Number(a.working.length > 0) || a.bot.name.localeCompare(b.bot.name),
  );
}

function botRoutines(): BotRoutines[] {
  const owner = new Map<string, string>();
  for (const persona of personasState.list) for (const cron of persona.crons ?? []) owner.set(cron.id, persona.id);
  const found = new Map<string, BotRoutines>();
  for (const cron of routines) {
    const at = cron.enabled && !cron.archived ? cronNextFire(cron) : null;
    if (at === null) continue;
    const key = owner.get(cron.id) ?? PERSONAL_BOT;
    const entry = found.get(key);
    if (!entry) found.set(key, { bot: botOf(key), next: cron, at, more: 0 });
    else {
      entry.more += 1;
      if (at < entry.at) Object.assign(entry, { next: cron, at });
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
}

function todaysFacts(): Fact[] {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return facts.filter((fact) => fact.createdAt >= dayStart).sort((a, b) => b.createdAt - a.createdAt);
}

function placeOf(session: CoreSession): string {
  if (session.type === "dm") return "Private to you";
  const context = contextsState.list.find((candidate) => candidate.scopeId === session.scopeId);
  return scopeCrumb(session.scopeId, context?.name ?? session.channelName ?? null) ?? "Shared chat";
}

function needsRow(session: CoreSession): TemplateResult {
  const bot = botOf(session.personaId ?? PERSONAL_BOT);
  const mentioned = showsUnread(session) && session.mentions;
  const preview = replyPreviews.get(session.id) ?? session.replyPreview ?? "";
  return html`<button class="list-row activity-row" type="button" @click=${() => void openSession(session)}>
    ${avatar(bot, 32, "waiting")}
    <span class="activity-text">
      <span class="activity-line"
        ><b
          >${
            mentioned
              ? `${session.mentions} ${session.mentions === 1 ? "mention" : "mentions"}`
              : `${bot.name} needs you`
          }</b
        ><span dir="auto">${sessionTitle(session)} · ${placeOf(session)}</span></span
      >
      ${preview ? html`<span class="activity-preview" dir="auto">${plainText(preview)}</span>` : nothing}
    </span>
    <span class="list-row-date">${whenLabel(activityOf(session))}</span>
  </button>`;
}

function workCard(entry: BotWork): TemplateResult {
  const state: BotState = entry.working.length ? "working" : "waiting";
  const lead = (entry.working[0] ?? entry.waiting[0])!;
  const others = entry.working.length + entry.waiting.length - 1;
  return html`<article class="activity-card" data-state=${state}>
    <div class="activity-card-top">
      ${avatar(entry.bot, 40, state)}
      <span class="activity-text">
        <b dir="auto">${entry.bot.name}</b>
        <span class="activity-line"
          ><span class="activity-state" data-state=${state}>${BOT_STATE_LABELS[state]}</span
          ><span dir="auto">${sessionTitle(lead)}</span></span
        >
      </span>
      ${state === "working" ? liveTimer(true, lead.workingSince ?? activityOf(lead)) : nothing}
    </div>
    <p class="activity-where" dir="auto">
      ${placeOf(lead)}${others > 0 ? ` · ${others} more ${others === 1 ? "session" : "sessions"}` : ""}
    </p>
    <div class="activity-card-links">
      <button type="button" @click=${() => void openSession(lead)}>Open session</button>
      ${
        entry.bot.persona || entry.bot.key === PERSONAL_BOT
          ? html`<button type="button" @click=${() => void openBot(entry.bot)}>Main chat</button>`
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
    ${avatar(botOf(PERSONAL_BOT), 32)}
    <span class="activity-text">
      <span class="activity-line"><b>${brandName()} remembered</b></span>
      <span class="activity-preview" dir="auto">${fact.text}</span>
    </span>
    <span class="list-row-date">${whenLabel(fact.createdAt)}</span>
  </button>`;
}

export function drawActivity(): void {
  if (appState.currentView !== "activity" || !appState.mainEl) return;
  const live = liveThreads();
  const needs = sessionsNeedingYou(live);
  const work = botWork(live);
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
  const groups = [
    shows("needs") && needs.length ? { label: "Needs you", body: listRowsTpl(needs.map(needsRow)) } : null,
    shows("working") && work.length
      ? { label: "Bots working now", body: html`<div class="activity-cards">${work.map(workCard)}</div>` }
      : null,
    shows("routines") && upcoming.length
      ? { label: "Routines coming up", body: listRowsTpl(upcoming.map(routineRow)) }
      : null,
    shows("memory") && remembered.length
      ? { label: "Earlier today", body: listRowsTpl(remembered.map(factRow)) }
      : null,
  ].filter((group) => group !== null);
  const host = document.createElement("div");
  host.className = "pane activity-pane";
  render(
    html`${listPageHeadTpl({
        title: "Activity",
        subtitle: "What your bots need from you, and what every bot is doing right now.",
      })}
      <div class="resource-tabs" role="tablist" aria-label="Activity">
        ${tabs.map(
          ([value, label, count]) =>
            html`<button
              role="tab"
              type="button"
              aria-selected=${filter === value}
              class=${filter === value ? "active" : ""}
              @click=${() => {
                filter = value;
                drawActivity();
              }}
            >
              ${label}${count ? html`<span>${count}</span>` : nothing}
            </button>`,
        )}
      </div>
      ${notice ? html`<div class="status" role="alert">${notice}</div>` : nothing}
      ${
        groups.length
          ? listGroupsTpl(groups)
          : html`<div class="empty compact">Nothing needs you, and no bot is working.</div>`
      }`,
    host,
  );
  replacePanePreservingFocus(host);
  syncLiveTimers();
}

export async function renderActivity(): Promise<void> {
  if (appState.currentView !== "activity") return;
  const seq = appState.viewRenderSeq;
  notice = "";
  drawActivity();
  const [crons, memory] = await Promise.allSettled([
    fetchCrons(),
    api<{ facts?: Fact[] }>("/api/memory"),
    refreshSessions({ silent: true }),
    ensureContexts(),
  ]);
  if (seq !== appState.viewRenderSeq || appState.currentView !== "activity") return;
  if (crons.status === "fulfilled") routines = [...crons.value.crons, ...(crons.value.visible ?? [])];
  else notice = errMessage(crons.reason, "Failed to load routines.");
  if (memory.status === "fulfilled") facts = memory.value.facts ?? [];
  else notice = errMessage(memory.reason, "Failed to load memory.");
  drawActivity();
}
