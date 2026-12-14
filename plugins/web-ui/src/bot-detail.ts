import { html, nothing, render, type TemplateResult } from "lit";
import { ChevronDown, Ellipsis, Folder, GitFork, Pencil, Settings2, Share2 } from "lucide";
import { composeKey, sendToNewChat } from "./bot-chat";
import { setScopePin, type CoreSession } from "./core-bridge";
import { pinToggleButton } from "./app-pins";
import { errMessage } from "../../chassis/src/errors";
import { botAvatarTpl, botTintStyle, elapsedLabel, type BotStatus } from "./bot-presence";
import { describeSchedule } from "./cron-format";
import { animateDetailsToggle } from "./details-motion";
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
import { closeFormMenus, relTime, toggleFormMenu, workingWave } from "./ui";
import { cronTitle, type Flash, type ManageField, type PersonaDetail, type PersonaView } from "./bot-types";

const CHATS_SHOWN = 5;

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
  } else if (waitingIds.has(session.id)) state = "waiting";
  else if (session.unread) state = "unread";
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
  updatePins: (personaId: string, pinnedSessions: CoreSession[]) => void;
  forkPersona: (persona: PersonaView) => void;
  sharePersona: (persona: PersonaView) => Promise<void>;
  statusOf: (persona: Pick<PersonaView, "id" | "crons">) => BotStatus;
  presenceKeyOf: (personas: readonly Pick<PersonaView, "id" | "crons">[]) => string;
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
  let chatsOpen = false;
  let cronsOpen = false;
  const chatsTpl = (chats: BotRow[]): TemplateResult => {
    if (!chats.length)
      return html`<div class="bot-chat-empty">
        No chats with ${persona.name} yet. Send a message above to start one.
      </div>`;
    const hidden = chats.slice(CHATS_SHOWN);
    const unread = hidden.filter((row) => row.state === "unread").length;
    const more = hidden.length
      ? html`<button
          class="archived-toggle bot-chats-more"
          type="button"
          aria-expanded=${chatsOpen ? "true" : "false"}
          @click=${() => {
            chatsOpen = !chatsOpen;
            draw();
          }}
        >
          <span>${chatsOpen ? "Show fewer" : `Show ${hidden.length} more${unread ? ` · ${unread} unread` : ""}`}</span>
          ${icon(ChevronDown, 14)}
        </button>`
      : nothing;
    const shown = chatsOpen ? chats : chats.slice(0, CHATS_SHOWN);
    return html`${listRowsTpl(shown.map((row) => renderRow(row, false)))}${more}`;
  };
  const cronsTpl = (): TemplateResult | typeof nothing => {
    const crons = persona.crons ?? [];
    if (!crons.length) return nothing;
    return html`<details
      class="list-group bot-crons"
      ?open=${cronsOpen}
      @toggle=${(e: Event) => {
        cronsOpen = (e.currentTarget as HTMLDetailsElement).open;
      }}
    >
      <summary @click=${animateDetailsToggle}>
        <h2>Crons<span class="bot-group-count"> · ${crons.length}</span>${icon(ChevronDown, 14)}</h2>
      </summary>
      ${listRowsTpl(
        crons.map(
          (cron) =>
            html`<button
              class="list-row bot-cron-row"
              type="button"
              data-enabled=${cron.enabled ? "true" : "false"}
              @click=${() => deps.onOpenCron(cron.id)}
            >
              <span class="list-row-title" dir="auto">${cronTitle(cron)}</span>
              <span class="list-row-meta">${cron.enabled ? describeSchedule(cron.schedule) : "Paused"}</span>
            </button>`,
        ),
      )}
    </details>`;
  };
  const feed = (status: BotStatus): TemplateResult => {
    const pinned = pinnedRowsOf(persona, status);
    const pinnedIds = new Set(pinned.map((row) => row.id));
    const rows = chatRowsOf(status).filter((row) => !pinnedIds.has(row.id));
    const waiting = rows.filter((row) => row.state === "waiting");
    const chats = rows.filter((row) => row.state !== "waiting");
    const groups = [];
    if (waiting.length)
      groups.push({ label: "Needs you", body: listRowsTpl(waiting.map((row) => renderRow(row, false))) });
    if (pinned.length) groups.push({ label: "Pinned", body: listRowsTpl(pinned.map((row) => renderRow(row, true))) });
    if (chats.length || !groups.length)
      groups.push({
        label: "Chats",
        heading: html`Chats${chats.length ? html`<span class="bot-group-count"> · ${chats.length}</span>` : nothing}`,
        body: chatsTpl(chats),
      });
    return html`<div class="bot-feed">${listGroupsTpl(groups)} ${cronsTpl()}</div>`;
  };
  const composer = (): TemplateResult =>
    html`<div class="bot-compose">
      ${embeddedComposer(key, {
        placeholder: `Start a new chat with ${persona.name}`,
        prepareSubmit: () => async (text) => {
          await sendToNewChat(persona.id, text);
        },
      })}
    </div>`;
  const menuItem = (glyph: Parameters<typeof icon>[0], label: string, run: () => void): TemplateResult =>
    html`<button
      class="menu-option"
      type="button"
      role="menuitem"
      @click=${() => {
        closeFormMenus();
        run();
      }}
    >
      ${icon(glyph, 16)}<span class="menu-option-copy"><span class="menu-option-label">${label}</span></span>
    </button>`;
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
        <div class="bot-manage-topbar">
          ${listBackLink("Bots", deps.onBack)}
          <div class="bot-manage-topbar-right">
            <button class="bot-head-manage" type="button" @click=${() => manage()}>
              ${icon(editable ? Pencil : Settings2, 14)}<span>${editable ? "Edit" : "Details"}</span>
            </button>
            <button class="bot-head-manage" type="button" @click=${() => deps.onOpenFiles(persona)}>
              ${icon(Folder, 14)}<span>Files</span>
            </button>
            <div class="menu-control form-menu-control bot-more" data-align="right" data-drop="down">
              <button
                class="bot-head-manage menu-button"
                type="button"
                aria-label="More actions"
                aria-haspopup="menu"
                aria-expanded="false"
                @click=${toggleFormMenu}
              >
                ${icon(Ellipsis, 16)}
              </button>
              <div class="menu-popover" role="menu" hidden>
                ${menuItem(GitFork, "Fork", () => deps.forkPersona(persona))}
                ${menuItem(Share2, "Share", () => void deps.sharePersona(persona))}
              </div>
            </div>
          </div>
        </div>
        <header class="bot-head">
          ${botAvatarTpl(persona, 64, status.state)}
          <h1 class="pane-title bot-head-name" dir="auto">${persona.name}</h1>
          ${description()}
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
