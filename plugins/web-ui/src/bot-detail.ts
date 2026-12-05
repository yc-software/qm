import { html, nothing, render, type TemplateResult } from "lit";
import { Pencil, Settings2 } from "lucide";
import { botChat, composeKey, sendToBotChat, standingBotChat } from "./bot-chat";
import { botDriveTpl, fetchDrive, openDriveFile, type DriveFile } from "./bot-drive";
import { botWorkersTpl } from "./bot-workers";
import {
  askBot,
  botConnectedTpl,
  fetchConnected,
  mentionedBot,
  needsOwner,
  openAskDialog,
  openCodeDialog,
  openEndDialog,
  withdrawAsk,
  type ConnectedBots,
} from "./bot-connected";
import { personasState } from "./shell-state";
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
import { watchBots } from "./bot-watch";
import { embeddedComposer } from "./embedded-composer";
import { resetContextModel } from "./context-model";
import { icon } from "./icons";
import { listBackLink, listRowsTpl, listSelect } from "./list-page";
import { resetPersonaSlack } from "./persona-slack";
import { activityOf } from "./session-list";
import { openSession, sessionTitle } from "./sessions";
import { botDropHandlers } from "./bot-drop";
import { isTouch } from "./viewport";
import { errMessage } from "../../chassis/src/errors";
import { tip } from "./tooltip";
import { relTime, workingWave } from "./ui";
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

type BotTab = "chat" | "workers" | "drive" | "connected";

const BOT_TABS: ReadonlyArray<[BotTab, string]> = [
  ["chat", "Chat"],
  ["workers", "Workers"],
  ["drive", "Drive"],
  ["connected", "Connected bots"],
];

function botRooms(persona: PersonaDetail): Array<[string, string]> {
  const shared = new Set(persona.access.map((grant) => grant.scopeId));
  const teams = contextsState.list
    .filter((context) => context.project && shared.has(context.scopeId))
    .map((context): [string, string] => [context.scopeId, context.name ?? context.project!.name]);
  const personal = personalScopeId();
  return [...teams, ...(personal ? [[personal, "Just me"] as [string, string]] : [])];
}

const asksOf = (connection: ConnectedBots["connections"][number]) => ({
  name: connection.direction === "asks" && connection.state !== "proposed" ? connection.bot : "",
  to: (): Parameters<typeof askBot>[1] => ({ connectionId: connection.id }),
});

const sharedOf = (bot: { id: string; name: string }) => ({
  name: bot.name,
  to: (scopeId: string): Parameters<typeof askBot>[1] => ({ personaId: bot.id, scopeId }),
});

const rowsKey = (rows: readonly BotRow[]): string =>
  rows.map((row) => `${row.id}|${row.title}|${row.state}|${row.label}`).join("\n");

export interface PersonaDetailDeps {
  host: HTMLElement | null;
  canEdit: boolean;
  actionError: () => string;
  clearActionError: () => void;
  reportError: (message: string) => void;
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
  let drive: { files: DriveFile[]; next?: string } | null = null;
  let connected: ConnectedBots | null = null;
  let request = 0;
  const openDetails = new Set<string>();
  const rooms = (): Array<[string, string]> => botRooms(persona);
  const roomScope = (): string => (rooms().some(([scope]) => scope === room) ? room : persona.homeScopeId);
  const load = async (): Promise<void> => {
    const mine = ++request;
    const shown = tab;
    try {
      const found = await standingBotChat(persona.id, roomScope());
      const kids = found && shown === "workers" ? await fetchSessionChildren(found.id) : null;
      const files = found && shown === "drive" ? await fetchDrive(found.id) : { files: [] };
      const links = found ? await fetchConnected(found.id) : { owner: false, connections: [] };
      if (mine !== request) return;
      chat = found;
      workers = kids ?? [];
      drive = files;
      connected = links;
    } catch (e) {
      if (mine !== request) return;
      return failed(e, `Couldn't load ${persona.name}'s ${BOT_TABS.find(([value]) => value === shown)![1]}.`);
    }
    draw();
  };
  const failed = (e: unknown, fallback: string): void => {
    deps.reportError(errMessage(e, fallback));
    chat ??= null;
    drive ??= { files: [] };
    connected ??= { owner: false, connections: [] };
    draw();
  };
  const ask = async (to: Parameters<typeof askBot>[1], question: string, botName: string): Promise<void> => {
    const room = chat ?? (await botChat(persona.id, roomScope()));
    if (!(await askBot(room.id, to, question))) return;
    flash = `Asked ${botName}. The answer arrives in ${persona.name}'s chat.`;
    show("connected");
  };
  const show = (next: BotTab, scope = roomScope()): void => {
    tab = next;
    room = scope;
    chat = undefined;
    workers = null;
    drive = null;
    connected = null;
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
              ${label}${
                value === "connected" && needsOwner(connected)
                  ? html`<span class="bot-chat-dot" role="img" aria-label="Needs you"></span>`
                  : nothing
              }
            </button>`,
        )}
      </div>
      ${rooms().length > 1 ? listSelect("Team/Project", roomScope(), rooms(), (scope) => show(tab, scope)) : nothing}
    </div>`;
  const panel = (status: BotStatus): TemplateResult => {
    if (tab !== "chat" && chat === undefined) return html`<p class="hint" role="status">Loading…</p>`;
    if (tab === "connected" && !chat)
      return html`<div class="bot-chat-empty">
        ${persona.name} has no chat with this team yet. Send it a message in Chat first.
      </div>`;
    if (tab === "workers")
      return botWorkersTpl(persona.name, chat ?? null, workers, openDetails, {
        instruct: (worker) => void openSession(worker),
        toggleDetails: (workerId) => {
          if (!openDetails.delete(workerId)) openDetails.add(workerId);
          draw();
        },
      });
    if (tab === "drive")
      return botDriveTpl(persona.name, chat?.id ?? null, drive, {
        open: (file) =>
          void (async () =>
            openDriveFile((chat ?? (await botChat(persona.id, roomScope()))).id, file, () => void load()))().catch(
            (e: unknown) => failed(e, `Couldn't open ${persona.name}'s Drive.`),
          ),
        more: () => {
          const mine = request;
          void fetchDrive(chat!.id, drive?.next).then(
            (page) => {
              if (mine !== request) return;
              drive = { files: [...(drive?.files ?? []), ...page.files], ...(page.next ? { next: page.next } : {}) };
              draw();
            },
            (e: unknown) => failed(e, `Couldn't load more of ${persona.name}'s Drive.`),
          );
        },
      });
    if (tab === "connected")
      return botConnectedTpl(persona.name, connected, {
        connect: () => chat && openAskDialog(chat.id, persona.name, null, () => void load()),
        ask: (connection) => chat && openAskDialog(chat.id, persona.name, connection, () => void load()),
        code: () => chat && openCodeDialog(chat.id, persona.name),
        end: (connection) => openEndDialog(connection, () => void load()),
        withdraw: (exchange) =>
          void withdrawAsk(exchange.id).then(
            () => void load(),
            (e: unknown) => failed(e, "Couldn't withdraw the question."),
          ),
      });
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
        prepareSubmit: () => {
          const scope = roomScope();
          return async (text) => {
            const others = personasState.list.filter((bot) => bot.id !== persona.id);
            const mention = mentionedBot(text, [
              ...(connected?.connections ?? []).map(asksOf),
              ...others.map(sharedOf),
            ]);
            if (!mention) return sendToBotChat(persona.id, text, [], scope);
            await ask(mention.bot.to(scope), mention.question, mention.bot.name);
          };
        },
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
  void load();
  void ensureContexts().then(draw);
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
