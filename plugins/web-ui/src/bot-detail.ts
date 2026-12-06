import { html, nothing, render, type TemplateResult } from "lit";
import { Pencil, Settings2 } from "lucide";
import { composeKey, standingBotChat } from "./bot-chat";
import { botWorkersTpl } from "./bot-workers";
import { subagentRows } from "./subagent-activity";
import { createSubagentStops } from "./subagent-row";
import { reportHandledError } from "./browser-errors";
import { contextsState, ensureContexts, personalScopeId } from "./contexts";
import { fetchSessionChildren, type CoreSession } from "./core-bridge";
import {
  BOT_STATE_LABELS,
  botAvatarTpl,
  botStatusText,
  botStatusTpl,
  botTintStyle,
  elapsedLabel,
  type BotStatus,
} from "./bot-presence";
import { botTreeChanged, watchBots } from "./bot-watch";
import { embeddedComposer } from "./embedded-composer";
import { resetContextModel } from "./context-model";
import { icon } from "./icons";
import { listBackLink, listRowsTpl } from "./list-page";
import { resetPersonaSlack } from "./persona-slack";
import { activityOf } from "./session-list";
import { openSession, sessionsState, sessionTitle } from "./sessions";
import { botDropHandlers } from "./bot-drop";
import { isTouch } from "./viewport";
import { tip } from "./tooltip";
import { fieldSelect, relTime, workingWave } from "./ui";
import type { Flash, ManageField, PersonaDetail, PersonaView } from "./bot-types";

function statusTarget(status: BotStatus, openCron: (cronId: string) => void): (() => void) | null {
  const session = status.waiting[0] ?? status.working[0];
  if (session) return () => void openSession(session);
  const next = status.upcoming[0];
  if (next) return () => openCron(next.cron.id);
  const last = status.recent[0];
  return last ? () => void openSession(last) : null;
}

type BotRowState = "working" | "waiting" | "unread" | "idle";

interface BotRow {
  id: string;
  title: string;
  state: BotRowState;
  label: string;
  open: () => void;
}

function chatRowsOf(status: BotStatus, now = Date.now()): BotRow[] {
  const waiting = new Set(status.waiting);
  const working = status.working
    .filter((session) => !waiting.has(session))
    .sort((a, b) => activityOf(b) - activityOf(a));
  const recent = status.recent.filter((session) => !waiting.has(session));
  return [...status.waiting, ...working, ...recent].map((session) => {
    let state: BotRowState = "idle";
    let label = relTime(activityOf(session));
    if (waiting.has(session)) {
      state = "waiting";
      label = BOT_STATE_LABELS.waiting;
    } else if (session.working) {
      state = "working";
      label = elapsedLabel(session.workingSince ?? activityOf(session), now);
    } else if (session.unread) state = "unread";
    const team = session.botRootId === session.id && session.type === "group" ? session.channelName : null;
    const title = team ? `${sessionTitle(session)} · ${team}` : sessionTitle(session);
    return { id: session.id, title, state, label, open: () => void openSession(session) };
  });
}

function botRowTpl(row: BotRow): TemplateResult {
  let mark: TemplateResult | typeof nothing = nothing;
  if (row.state === "working") mark = html`<span class="bot-chat-mark">${workingWave()}</span>`;
  else if (row.state !== "idle") mark = html`<span class="bot-chat-dot" aria-hidden="true"></span>`;
  return html`<button class="list-row bot-chat-row" type="button" data-state=${row.state} @click=${row.open}>
    <span class="list-row-title" dir="auto">${row.title}</span>
    <span class="list-row-meta bot-chat-meta">${mark}<span>${row.label}</span></span>
  </button>`;
}

type BotTab = "chat" | "workers";

const BOT_TABS: ReadonlyArray<[BotTab, string]> = [
  ["chat", "Chat"],
  ["workers", "Workers"],
];

function botRooms(persona: PersonaDetail): Array<[string, string]> {
  const shared = new Set(persona.access.map((grant) => grant.scopeId));
  const teams = contextsState.list
    .filter((context) => context.project && shared.has(context.scopeId))
    .map((context): [string, string] => [context.scopeId, context.name ?? context.project!.name]);
  const personal = personalScopeId();
  return [...teams, ...(personal ? [[personal, "Just me"] as [string, string]] : [])];
}

const WORKER_POLL_MS = 4000;
let workerPoll: ReturnType<typeof setTimeout> | undefined;

const rowsKey = (rows: readonly BotRow[]): string =>
  rows.map((row) => `${row.id}|${row.title}|${row.state}|${row.label}`).join("\n");

export interface PersonaDetailDeps {
  host: HTMLElement | null;
  canEdit: boolean;
  actionError: () => string;
  clearActionError: () => void;
  syncUrl: (personaId: string, push: boolean) => void;
  onBack: () => void;
  onManage: (personaId: string, field?: ManageField) => void;
  onOpenCron: (cronId: string) => void;
  statusOf: (persona: Pick<PersonaView, "id" | "crons">) => BotStatus;
  statusTextOf: (status: BotStatus) => ReturnType<typeof botStatusText>;
  presenceKeyOf: (personas: readonly Pick<PersonaView, "id" | "crons">[]) => string;
  noteTpl: (note: NonNullable<BotStatus["note"]>) => TemplateResult;
  fetchPersona: (id: string) => Promise<PersonaDetail>;
  setRedraw: (draw: () => void) => void;
}

export function showPersonaDetail(persona: PersonaDetail, flash: Flash, push: boolean, deps: PersonaDetailDeps): void {
  const { host } = deps;
  if (!host) return;
  const fresh = !host.hasChildNodes();
  deps.syncUrl(persona.id, push);
  deps.clearActionError();
  resetContextModel();
  resetPersonaSlack();
  const editable = deps.canEdit;
  const manage = (field?: ManageField): void => deps.onManage(persona.id, field);
  const description = (): TemplateResult | typeof nothing => {
    if (!editable)
      return persona.description
        ? html`<p class="bot-head-description" dir="auto">${persona.description}</p>`
        : nothing;
    return html`<button
      class="bot-head-description ${persona.description ? "" : "empty"}"
      type="button"
      aria-label="Edit description"
      ${tip("Edit in bot settings")}
      @click=${() => manage("description")}
    >
      <span dir="auto">${persona.description || "Add a description"}</span>${icon(Pencil, 13)}
    </button>`;
  };
  let tab: BotTab = "chat";
  let room = "";
  let chat: CoreSession | null | undefined;
  let workers: CoreSession[] | null = null;
  let loadFailed = false;
  let request = 0;
  const workerStops = createSubagentStops(
    () => draw(),
    () => void load(),
  );
  const rooms = (): Array<[string, string]> => botRooms(persona);
  const roomScope = (): string => (rooms().some(([scope]) => scope === room) ? room : persona.homeScopeId);
  const load = async (): Promise<void> => {
    const mine = ++request;
    clearTimeout(workerPoll);
    if (tab === "chat") return;
    try {
      const found = chat ?? (await standingBotChat(persona.id, roomScope()));
      const kids = found ? await fetchSessionChildren(found.id) : [];
      if (mine !== request) return;
      chat = found;
      workers = kids;
      loadFailed = false;
      if (found && subagentRows([found, ...(kids ?? [])], found.id).some((row) => row.state === "working"))
        workerPoll = setTimeout(() => botTreeChanged(found.threadRef), WORKER_POLL_MS);
    } catch (error) {
      reportHandledError("web:bot_workers", error);
      if (mine !== request) return;
      loadFailed = true;
    }
    draw();
  };
  const show = (next: BotTab, scope = roomScope()): void => {
    tab = next;
    room = scope;
    chat = undefined;
    workers = null;
    loadFailed = false;
    draw();
    void load();
  };
  const tabs = (): TemplateResult =>
    html`<div class="bot-tabs">
      <div class="resource-tabs" role="tablist" aria-label=${`${persona.name} sections`}>
        ${BOT_TABS.map(
          ([value, label]) =>
            html`<button
              role="tab"
              type="button"
              class=${tab === value ? "active" : ""}
              aria-selected=${tab === value}
              @click=${() => show(value)}
            >
              ${label}
            </button>`,
        )}
      </div>
      ${
        rooms().length > 1
          ? html`<label class="list-select"
              ><span>Team/Project</span>${fieldSelect({
                compact: true,
                value: roomScope(),
                onChange: (scope) => show(tab, scope),
                options: rooms().map(
                  ([scope, name]) => html`<option value=${scope} ?selected=${scope === roomScope()}>${name}</option>`,
                ),
              })}</label
            >`
          : nothing
      }
    </div>`;
  const panel = (status: BotStatus): TemplateResult => {
    if (tab === "workers" && loadFailed)
      return html`<div class="empty compact">
        <p role="alert">Couldn't load ${persona.name}'s Workers.</p>
        <button class="btn" type="button" @click=${() => show(tab)}>Retry</button>
      </div>`;
    if (tab === "workers" && chat === undefined) return html`<p class="hint" role="status">Loading…</p>`;
    if (tab === "workers") return botWorkersTpl(persona.name, chat ?? null, workers, workerStops);
    const chats = chatRowsOf(status);
    return chats.length
      ? listRowsTpl(chats.map(botRowTpl))
      : html`<div class="bot-chat-empty">No chats with ${persona.name} yet. Send a message below to start.</div>`;
  };
  const feed = (status: BotStatus): TemplateResult =>
    html`<div class="bot-feed" role="tabpanel" aria-label=${BOT_TABS.find(([value]) => value === tab)![1]}>
      ${panel(status)}
    </div>`;
  const composer = (): TemplateResult =>
    html`<div class="bot-compose">
      ${embeddedComposer(composeKey(persona.id, roomScope()), {
        placeholder: `Message ${persona.name}`,
        bot: () => ({ id: persona.id, name: persona.name, scopeId: roomScope() }),
      })}
    </div>`;
  const drop = botDropHandlers(persona.id);
  const draw = (): void => {
    const status = deps.statusOf(persona);
    render(
      html`<div
        class="bot-page persona-detail bot-detail"
        style=${botTintStyle(persona)}
        @dragenter=${drop.dragenter}
        @dragover=${drop.dragover}
        @dragleave=${drop.dragleave}
        @drop=${drop.drop}
      >
        ${listBackLink("Bots", deps.onBack)}
        <header class="bot-head">
          ${botAvatarTpl(persona, 60, status.state)}
          <div class="bot-head-text">
            <div class="bot-head-top">
              <h1 class="pane-title bot-head-name" dir="auto">${persona.name}</h1>
              <button class="bot-head-manage" type="button" @click=${() => manage()}>
                ${icon(Settings2, 14)}<span>${editable ? "Manage" : "Details"}</span>
              </button>
            </div>
            ${description()}
            <div class="bot-head-status">
              ${botStatusTpl(deps.statusTextOf(status), status.state, statusTarget(status, deps.onOpenCron))}
            </div>
            ${status.note ? deps.noteTpl(status.note) : nothing}
          </div>
        </header>
        ${flash ? html`<div class="action-notice" role="status">${flash}</div>` : nothing}
        ${deps.actionError() ? html`<div class="form-error persona-action-error" role="alert">${deps.actionError()}</div>` : nothing}
        ${tabs()} ${feed(status)} ${tab === "chat" ? composer() : nothing}
      </div>`,
      host,
    );
  };
  deps.setRedraw(draw);
  draw();
  void ensureContexts().then(draw);
  watchBots(
    () => `${deps.presenceKeyOf([persona])}\n${rowsKey(chatRowsOf(deps.statusOf(persona)))}`,
    draw,
    async () => {
      persona.crons = (await deps.fetchPersona(persona.id)).crons;
    },
    () => persona.crons ?? [],
    (threadRef) => {
      if (tab !== "workers") return;
      const row = sessionsState.list.find((session) => session.threadRef === threadRef);
      if (!row || (chat ? row.botRootId === chat.id : row.personaId === persona.id)) void load();
    },
  );
  const input = host.querySelector<HTMLTextAreaElement>(".bot-compose .composer-input");
  if (fresh && input && !isTouch()) input.focus({ preventScroll: true });
}
