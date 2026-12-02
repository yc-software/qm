import { html, nothing, render, type TemplateResult } from "lit";
import { Brain, Pencil, Settings2 } from "lucide";
import { composeKey, sendToNewChat } from "./bot-chat";
import {
  BOT_STATE_LABELS,
  botAvatarTpl,
  botStatusText,
  botStatusTpl,
  botTintStyle,
  elapsedLabel,
  type BotStatus,
} from "./bot-presence";
import { watchBots } from "./bot-watch";
import { embeddedComposer } from "./embedded-composer";
import { resetContextModel } from "./context-model";
import { icon } from "./icons";
import { listBackLink, listGroupsTpl, listRowsTpl } from "./list-page";
import { resetPersonaSlack } from "./persona-slack";
import { activityOf } from "./session-list";
import { openSession, sessionTitle } from "./sessions";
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

function chatRowsOf(status: BotStatus, now = Date.now()): BotRow[] {
  const waiting = new Set(status.waiting);
  const working = [...status.working].sort((a, b) => activityOf(b) - activityOf(a));
  return [...working, ...status.recent].map((session) => {
    let state: BotRowState = "idle";
    let label = relTime(activityOf(session));
    if (session.working) {
      state = "working";
      label = elapsedLabel(session.workingSince ?? activityOf(session), now);
    } else if (waiting.has(session)) {
      state = "waiting";
      label = BOT_STATE_LABELS.waiting;
    } else if (session.unread) state = "unread";
    return { id: session.id, title: sessionTitle(session), state, label, open: () => void openSession(session) };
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
  onMemory: (personaId: string) => void;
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
  const feed = (status: BotStatus): TemplateResult => {
    const chats = chatRowsOf(status);
    return html`<div class="bot-feed">
      ${listGroupsTpl([
        {
          label: "Chats",
          body: chats.length
            ? listRowsTpl(chats.map(botRowTpl))
            : html`<div class="bot-chat-empty">
                No chats with ${persona.name} yet. Send a message below to start one.
              </div>`,
        },
      ])}
    </div>`;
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
  const draw = (): void => {
    const status = deps.statusOf(persona);
    render(
      html`<div class="bot-page persona-detail bot-detail">
        ${listBackLink("Bots", deps.onBack)}
        <header class="bot-head" style=${botTintStyle(persona)}>
          ${botAvatarTpl(persona, 60, status.state)}
          <div class="bot-head-text">
            <div class="bot-head-top">
              <h1 class="pane-title bot-head-name" dir="auto">${persona.name}</h1>
              <span class="bot-head-actions">
                <button class="bot-head-manage" type="button" @click=${() => deps.onMemory(persona.id)}>
                  ${icon(Brain, 14)}<span>Memory</span>
                </button>
                <button class="bot-head-manage" type="button" @click=${() => manage()}>
                  ${icon(Settings2, 14)}<span>${editable ? "Manage" : "Details"}</span>
                </button>
              </span>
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
        ${feed(status)} ${composer()}
      </div>`,
      host,
    );
  };
  deps.setRedraw(draw);
  draw();
  watchBots(
    () => `${deps.presenceKeyOf([persona])}\n${rowsKey(chatRowsOf(deps.statusOf(persona)))}`,
    draw,
    async () => {
      persona.crons = (await deps.fetchPersona(persona.id)).crons;
    },
    () => persona.crons ?? [],
  );
  const input = host.querySelector<HTMLTextAreaElement>(".bot-compose .composer-input");
  if (fresh && input && !isTouch()) input.focus({ preventScroll: true });
}
