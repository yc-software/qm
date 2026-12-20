import { html, nothing, render, type TemplateResult } from "lit";
import { BookOpen, Folder, Pencil, Settings2 } from "lucide";
import { composeKey, sendToNewChat } from "./bot-chat";
import { setScopePin, type CoreSession } from "./core-bridge";
import { pinToggleButton } from "./app-pins";
import { errMessage } from "../../chassis/src/errors";
import {
  BOT_STATE_LABELS,
  botAvatarTpl,
  botStatusText,
  botStatusTpl,
  botTintStyle,
  elapsedLabel,
  type BotStatus,
} from "./bot-presence";
import { botKeepsPages } from "./bot-pages";
import { watchBots } from "./bot-watch";
import { embeddedComposer } from "./embedded-composer";
import { resetContextModel } from "./context-model";
import { icon } from "./icons";
import { listBackLink, listGroupsTpl, listRowsTpl } from "./list-page";
import { resetPersonaSlack } from "./persona-slack";
import { activityOf } from "./session-list";
import { openSession, sessionsState, sessionTitle } from "./sessions";
import { botDropHandlers } from "./bot-drop";
import { isTouch } from "./viewport";
import { tip } from "./tooltip";
import { relTime, workingWave } from "./ui";
import type { Flash, ManageField, PersonaDetail, PersonaView } from "./bot-types";

function statusTarget(status: BotStatus, openCron: (cronId: string) => void): (() => void) | null {
  const session = status.working[0] ?? status.waiting[0];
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

function rowFromSession(session: CoreSession, waitingIds: ReadonlySet<string>, now: number): BotRow {
  let state: BotRowState = "idle";
  let label = relTime(activityOf(session));
  if (session.working) {
    state = "working";
    label = elapsedLabel(session.workingSince ?? activityOf(session), now);
  } else if (waitingIds.has(session.id)) {
    state = "waiting";
    label = BOT_STATE_LABELS.waiting;
  } else if (session.unread) state = "unread";
  return { id: session.id, title: sessionTitle(session), state, label, open: () => void openSession(session) };
}

function chatRowsOf(status: BotStatus, now = Date.now()): BotRow[] {
  const waitingIds = new Set(status.waiting.map((s) => s.id));
  const working = [...status.working].sort((a, b) => activityOf(b) - activityOf(a));
  return [...working, ...status.recent].map((session) => rowFromSession(session, waitingIds, now));
}

function pinnedRowsOf(persona: PersonaDetail, status: BotStatus, now = Date.now()): BotRow[] {
  const pins = persona.pinnedSessions ?? [];
  if (!pins.length) return [];
  const waitingIds = new Set(status.waiting.map((s) => s.id));
  const liveById = new Map(sessionsState.list.map((s) => [s.id, s]));
  return pins.map((session) => rowFromSession(liveById.get(session.id) ?? session, waitingIds, now));
}

function botRowTpl(row: BotRow, pin?: { pinned: boolean; busy: boolean; onToggle: () => void }): TemplateResult {
  let mark: TemplateResult | typeof nothing = nothing;
  if (row.state === "working") mark = html`<span class="bot-chat-mark">${workingWave()}</span>`;
  else if (row.state !== "idle") mark = html`<span class="bot-chat-dot" aria-hidden="true"></span>`;
  const rowBtn = html`<button class="list-row bot-chat-row" type="button" data-state=${row.state} @click=${row.open}>
    <span class="list-row-title" dir="auto">${row.title}</span>
    <span class="list-row-meta bot-chat-meta">${mark}<span>${row.label}</span></span>
  </button>`;
  if (!pin) return rowBtn;
  return html`<div class="bot-chat-item${pin.pinned ? " pinned" : ""}">
    ${rowBtn}
    ${pinToggleButton({
      pinned: pin.pinned,
      busy: pin.busy,
      ariaLabel: pin.pinned ? `Unpin ${row.title}` : `Pin ${row.title}`,
      tooltip: pin.pinned ? "Unpin" : "Pin",
      onClick: pin.onToggle,
    })}
  </div>`;
}

const rowsKey = (rows: readonly BotRow[]): string =>
  rows.map((row) => `${row.id}|${row.title}|${row.state}|${row.label}`).join("\n");

export interface PersonaDetailDeps {
  host: HTMLElement | null;
  canEdit: boolean;
  actionError: () => string;
  setActionError: (msg: string) => void;
  clearActionError: () => void;
  syncUrl: (personaId: string, push: boolean) => void;
  onBack: () => void;
  onManage: (personaId: string, field?: ManageField) => void;
  onOpenCron: (cronId: string) => void;
  onOpenFiles: (persona: PersonaDetail) => void;
  onOpenPages: (personaId: string) => void;
  updatePins: (personaId: string, pinnedSessions: CoreSession[]) => void;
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
  const key = composeKey(persona.id);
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
  const botScope = `persona:${persona.id}`;
  let pinBusyId: string | null = null;
  const togglePin = async (sessionId: string, pinned: boolean): Promise<void> => {
    if (pinBusyId) return;
    pinBusyId = sessionId;
    deps.clearActionError();
    draw();
    try {
      const next = await setScopePin(botScope, sessionId, pinned);
      persona.pinnedSessions = next.sessions ?? [];
      deps.updatePins(persona.id, persona.pinnedSessions);
    } catch (e) {
      deps.setActionError(errMessage(e, pinned ? "Couldn't unpin that chat." : "Couldn't pin that chat."));
    } finally {
      pinBusyId = null;
      draw();
    }
  };
  const renderRow = (row: BotRow, pinned: boolean): TemplateResult =>
    botRowTpl(
      row,
      editable ? { pinned, busy: pinBusyId === row.id, onToggle: () => void togglePin(row.id, pinned) } : undefined,
    );
  const feed = (status: BotStatus): TemplateResult => {
    const pinned = pinnedRowsOf(persona, status);
    const pinnedIds = new Set(pinned.map((row) => row.id));
    const chats = chatRowsOf(status).filter((row) => !pinnedIds.has(row.id));
    const groups = [];
    if (pinned.length) groups.push({ label: "Pinned", body: listRowsTpl(pinned.map((row) => renderRow(row, true))) });
    if (chats.length || !pinned.length)
      groups.push({
        label: "Chats",
        body: chats.length
          ? listRowsTpl(chats.map((row) => renderRow(row, false)))
          : html`<div class="bot-chat-empty">
              No chats with ${persona.name} yet. Send a message above to start one.
            </div>`,
      });
    return html`<div class="bot-feed">${listGroupsTpl(groups)}</div>`;
  };
  const composer = (): TemplateResult =>
    html`<div class="bot-compose">
      ${embeddedComposer(key, {
        placeholder: `Message ${persona.name}`,
        prepareSubmit: () => async (text) => {
          await sendToNewChat(persona.id, text);
        },
      })}
    </div>`;
  const drop = botDropHandlers(persona.id);
  let noteOpen = false;
  let keepsPages = false;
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
        <div class="bot-manage-topbar">
          ${listBackLink("Bots", deps.onBack)}
          <div class="bot-manage-topbar-right">
            ${
              keepsPages
                ? html`<button class="bot-head-manage" type="button" @click=${() => deps.onOpenPages(persona.id)}>
                    ${icon(BookOpen, 14)}<span>Pages</span>
                  </button>`
                : nothing
            }
            <button class="bot-head-manage" type="button" @click=${() => manage()}>
              ${icon(Settings2, 14)}<span>${editable ? "Manage" : "Details"}</span>
            </button>
            <button class="bot-head-manage" type="button" @click=${() => deps.onOpenFiles(persona)}>
              ${icon(Folder, 14)}<span>Files</span>
            </button>
          </div>
        </div>
        <header class="bot-head">
          ${botAvatarTpl(persona, 72, status.state)}
          <h1 class="pane-title bot-head-name" dir="auto">${persona.name}</h1>
          ${description()}
          <div class="bot-head-status">
            ${botStatusTpl(deps.statusTextOf(status), status.state, statusTarget(status, deps.onOpenCron))}
          </div>
          ${
            status.note
              ? html`<button
                  class="bot-head-note"
                  type="button"
                  aria-expanded=${noteOpen ? "true" : "false"}
                  @click=${() => {
                    noteOpen = !noteOpen;
                    draw();
                  }}
                >
                  ${deps.noteTpl(status.note)}
                </button>`
              : nothing
          }
        </header>
        ${flash ? html`<div class="action-notice" role="status">${flash}</div>` : nothing}
        ${deps.actionError() ? html`<div class="form-error persona-action-error" role="alert">${deps.actionError()}</div>` : nothing}
        ${composer()} ${feed(status)}
      </div>`,
      host,
    );
  };
  deps.setRedraw(draw);
  draw();
  void botKeepsPages(persona.id).then((kept) => {
    keepsPages = kept;
    if (kept) draw();
  });
  watchBots(
    () => {
      const status = deps.statusOf(persona);
      return `${deps.presenceKeyOf([persona])}\n${rowsKey(pinnedRowsOf(persona, status))}\n${rowsKey(chatRowsOf(status))}`;
    },
    draw,
    async () => {
      const fresh = await deps.fetchPersona(persona.id);
      persona.crons = fresh.crons;
      persona.pinnedSessions = fresh.pinnedSessions;
      deps.updatePins(persona.id, fresh.pinnedSessions ?? []);
    },
    () => persona.crons ?? [],
  );
  const input = host.querySelector<HTMLTextAreaElement>(".bot-compose .composer-input");
  if (fresh && input && !isTouch()) input.focus({ preventScroll: true });
}
