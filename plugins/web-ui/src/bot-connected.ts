import { html, nothing, render, type TemplateResult } from "lit";
import { X } from "lucide";
import { api } from "./core-bridge";
import { icon } from "./icons";
import { listRowsTpl } from "./list-page";
import { copyText, relTime } from "./ui";
import { errMessage } from "../../chassis/src/errors";

type ConnectionState = "proposed" | "requested" | "active" | "paused" | "ended";
type ExchangeState = "proposed" | "waiting" | "held" | "released" | "declined" | "cancelled";

interface Exchange {
  id: string;
  question: string;
  asker: string;
  state: ExchangeState;
  reply?: string;
  unannounced?: true;
  createdAt: number;
  review: string | null;
  mine: boolean;
}

interface Connection {
  id: string;
  direction: "asks" | "answers";
  bot: string;
  team: string | null;
  owner: string | null;
  state: ConnectionState;
  direct: boolean;
  earlier: string | null;
  replyRule?: "ask" | "auto" | "direct";
  pins?: Array<{ path: string; seq: number }>;
  stalePins?: string[];
  review: string | null;
  manage: string | null;
  canEnd: boolean;
  exchanges: Exchange[];
}

export interface ConnectedBots {
  owner: boolean;
  askable: Array<{ roomId: string; bot: string; team: string | null }>;
  connections: Connection[];
}

type AskTarget = { connectionId: string } | { roomId: string } | { code: string };

const connectionsUrl = (chatId: string): string => `/api/sessions/${encodeURIComponent(chatId)}/bot-connections`;

export const fetchConnected = (chatId: string): Promise<ConnectedBots> => api(connectionsUrl(chatId));

export async function fetchEarlier(chatId: string, connection: Connection): Promise<Connection> {
  const query = new URLSearchParams({ connection: connection.id, before: String(connection.earlier) });
  const [older] = (await api<ConnectedBots>(`${connectionsUrl(chatId)}?${query}`)).connections;
  const shown = new Set(connection.exchanges.map((exchange) => exchange.id));
  return {
    ...connection,
    earlier: older?.earlier ?? null,
    exchanges: [...connection.exchanges, ...(older?.exchanges ?? []).filter((exchange) => !shown.has(exchange.id))],
  };
}

export const needsOwner = (view: ConnectedBots | null): boolean =>
  view?.connections.some(
    (connection) => connection.review || connection.exchanges.some((exchange) => exchange.review),
  ) ?? false;

async function askBot(chatId: string, to: AskTarget, question: string): Promise<boolean> {
  const { review } = await api<{ review: string | null }>(connectionsUrl(chatId), {
    method: "POST",
    body: JSON.stringify({ to, question }),
  });
  if (review) location.assign(review);
  return review === null;
}

function connectionLabel(connection: Connection): string {
  const owner = connection.owner ?? "its owner";
  if (connection.state === "proposed") return "Not sent yet";
  if (connection.state === "ended") return "Disconnected";
  if (connection.state === "paused")
    return connection.direction === "answers"
      ? "Paused: who can read their chat, or who owns this Bot, changed"
      : `Paused until ${owner} reviews it`;
  if (connection.state === "requested")
    return connection.direction === "answers" ? "Waiting for the owner's approval" : `Waiting for ${owner}`;
  if (connection.direction === "asks") return "Connected";
  if (connection.direct) return "Same people on both sides, so it answers without asking you";
  if (connection.stalePins?.length) return `File updated: ${connection.stalePins.join(", ")} needs re-approval`;
  return connection.replyRule === "auto"
    ? `Auto-reply from chosen files only · ${connection.pins?.length === 1 ? "1 chosen file" : `${connection.pins?.length ?? 0} chosen files`}`
    : "Ask me before replying";
}

function exchangeLabel(exchange: Exchange, connection: Connection): string {
  const labels: Record<ExchangeState, string> = {
    proposed: "Not sent yet",
    waiting: connection.state === "active" ? "Waiting for reply" : connectionLabel(connection),
    held: connection.direction === "answers" ? "Draft waiting for the owner" : "Waiting for reply",
    released: exchange.unannounced ? "Answered here only: the chat could not be told" : "Answered",
    declined: `${connection.direction === "asks" ? connection.bot : "This Bot"} did not answer`,
    cancelled: "Closed without an answer: the connection ended or the question was withdrawn",
  };
  return labels[exchange.state];
}

export interface ConnectedActions {
  connect: () => void;
  ask: (connection: Connection) => void;
  code: () => void;
  end: (connection: Connection) => void;
  withdraw: (exchange: Exchange) => void;
  earlier: (connection: Connection) => void;
}

function exchangeTpl(exchange: Exchange, connection: Connection, actions: ConnectedActions): TemplateResult {
  const open = exchange.state === "proposed" || exchange.state === "waiting";
  return html`<div class="bot-exchange" data-state=${exchange.state}>
    <p class="bot-exchange-question" dir="auto">${exchange.question}</p>
    ${exchange.reply ? html`<p class="bot-exchange-reply" dir="auto">${exchange.reply}</p>` : nothing}
    <span class="list-row-meta">
      ${exchange.asker} · ${relTime(exchange.createdAt)} · ${exchangeLabel(exchange, connection)}
    </span>
    <span class="bot-worker-actions">
      ${
        exchange.review
          ? html`<a class="btn primary" href=${exchange.review}
              >${exchange.state === "proposed" ? "Review & send" : "Review reply"}</a
            >`
          : nothing
      }
      ${
        exchange.mine && open
          ? html`<button class="btn" type="button" @click=${() => actions.withdraw(exchange)}>Withdraw</button>`
          : nothing
      }
    </span>
  </div>`;
}

function connectionTpl(botName: string, connection: Connection, actions: ConnectedActions): TemplateResult {
  const needs = Boolean(connection.review) || connection.exchanges.some((exchange) => exchange.review);
  const title =
    connection.direction === "asks" ? `${botName} asks ${connection.bot}` : `${connection.bot} asks ${botName}`;
  const asking = connection.direction === "asks" && connection.state !== "proposed";
  return html`<div class="list-row bot-worker-row bot-connected-row" data-state=${needs ? "waiting" : "resting"}>
    <div class="bot-worker-main">
      <span class="list-row-title" dir="auto">${title}${connection.team ? ` · ${connection.team}` : ""}</span>
      <span class="list-row-meta bot-chat-meta">
        ${needs ? html`<span class="bot-chat-dot" aria-hidden="true"></span>` : nothing}
        <span>${needs ? "Needs you" : connectionLabel(connection)}</span>
      </span>
      <span class="bot-worker-actions">
        ${connection.review ? html`<a class="btn primary" href=${connection.review}>Review</a>` : nothing}
        ${!connection.review && connection.manage ? html`<a class="btn" href=${connection.manage}>Manage</a>` : nothing}
        ${
          asking
            ? html`<button class="btn" type="button" @click=${() => actions.ask(connection)}>
                ${connection.state === "ended" ? "Request again" : "Ask"}
              </button>`
            : nothing
        }
        ${
          connection.canEnd
            ? html`<button class="btn" type="button" @click=${() => actions.end(connection)}>Disconnect</button>`
            : nothing
        }
      </span>
    </div>
    ${connection.exchanges.map((exchange) => exchangeTpl(exchange, connection, actions))}
    ${
      connection.earlier === null
        ? nothing
        : html`<button class="btn bot-connected-earlier" type="button" @click=${() => actions.earlier(connection)}>
            Show earlier questions
          </button>`
    }
  </div>`;
}

export function botConnectedTpl(
  botName: string,
  view: ConnectedBots | null,
  actions: ConnectedActions,
): TemplateResult {
  if (!view) return html`<p class="hint" role="status">Loading…</p>`;
  return html`<div class="bot-drive">
    <div class="bot-drive-head">
      <p class="hint">
        Bots ${botName} can ask, and Bots that can ask it. Bots with the same people talk freely. Another team only ever
        gets a reply its owner approved.
      </p>
      <span class="bot-worker-actions">
        ${view.owner ? html`<button class="btn" type="button" @click=${actions.code}>Get a connect code</button>` : nothing}
        ${view.owner ? html`<button class="btn" type="button" @click=${actions.connect}>Connect a bot</button>` : nothing}
      </span>
    </div>
    ${
      view.connections.length
        ? listRowsTpl(view.connections.map((connection) => connectionTpl(botName, connection, actions)))
        : html`<div class="bot-chat-empty">
            No bots connected yet.
            ${view.owner ? "Connect a bot, then ask it a question." : `${botName}'s owner connects other Bots here.`}
          </div>`
    }
  </div>`;
}

function dialogOf(heading: string, body: (close: () => void, redraw: () => void) => TemplateResult): void {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog bot-connected-dialog";
  dialog.setAttribute("aria-labelledby", "bot-connected-heading");
  const close = () => dialog.close();
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("close", () => {
    render(nothing, dialog);
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  });
  const draw = (): void => {
    render(
      html`<div class="project-dialog-head">
          <div><h2 id="bot-connected-heading" dir="auto">${heading}</h2></div>
          <button class="chip-x" type="button" aria-label="Close" @click=${close}>${icon(X, 16)}</button>
        </div>
        ${body(close, draw)}`,
      dialog,
    );
  };
  document.body.append(dialog);
  draw();
  dialog.showModal();
}

export function openAskDialog(
  chatId: string,
  botName: string,
  known: Pick<Connection, "id" | "bot" | "state" | "direct"> | null,
  askable: ConnectedBots["askable"],
  done: () => void,
): void {
  let code = "";
  let roomId = known ? "" : (askable[0]?.roomId ?? "");
  let question = "";
  let error = "";
  let busy = false;
  dialogOf(known ? `Ask ${known.bot}` : "Connect a bot", (close, redraw) => {
    const send = async (): Promise<void> => {
      busy = true;
      error = "";
      redraw();
      try {
        const fresh: AskTarget = roomId ? { roomId } : { code };
        if (await askBot(chatId, known ? { connectionId: known.id } : fresh, question)) {
          done();
          close();
        }
      } catch (e) {
        busy = false;
        error = errMessage(e, "Couldn't send. Try again.");
        redraw();
      }
    };
    return html`<div class="resource-form">
        ${
          known || !askable.length
            ? nothing
            : html`<label
                >Bot<select
                  @change=${(e: Event) => {
                    roomId = (e.target as HTMLSelectElement).value;
                    redraw();
                  }}
                >
                  ${askable.map(
                    (bot) =>
                      html`<option value=${bot.roomId} ?selected=${bot.roomId === roomId}>
                        ${bot.bot} · ${bot.team ?? "Just me"}
                      </option>`,
                  )}
                  <option value="" ?selected=${!roomId}>Another team's Bot (connect code)</option>
                </select></label
              >`
        }
        ${
          known || roomId
            ? nothing
            : html`<p class="hint">
                  Ask the other Bot's owner for a connect code. They get one under Connected bots on their Bot.
                </p>
                <label
                  >Connect code<input
                    autocomplete="off"
                    @input=${(e: Event) => {
                      code = (e.target as HTMLInputElement).value.trim();
                      redraw();
                    }}
                /></label>`
        }
        <label
          >${known?.state === "active" ? "Question" : "First question"}<textarea
            aria-label="Question"
            @input=${(e: Event) => {
              question = (e.target as HTMLTextAreaElement).value.trim();
              redraw();
            }}
          ></textarea>
        </label>
        ${
          known?.direct
            ? nothing
            : html`<p class="bot-connected-warning">
                If the other Bot belongs to another team, its owner and team will read this question. You confirm the
                exact text on the next page before anything leaves ${botName}'s team.
              </p>`
        }
        ${error ? html`<p class="form-error" role="alert">${error}</p>` : nothing}
      </div>
      <div class="project-dialog-actions actions">
        <button class="btn" type="button" @click=${close}>Cancel</button>
        <button
          class="btn primary"
          type="button"
          ?disabled=${busy || !question || (!known && !roomId && !code)}
          @click=${() => void send()}
        >
          ${known?.direct ? "Send" : "Review & send"}
        </button>
      </div>`;
  });
}

export function openCodeDialog(chatId: string, botName: string): void {
  let code = "";
  let error = "";
  dialogOf(`Connect code for ${botName}`, (close, redraw) => {
    if (!code && !error)
      void api<{ code: string }>(`/api/sessions/${encodeURIComponent(chatId)}/bot-connect-codes`, {
        method: "POST",
        body: "{}",
      }).then(
        (minted) => {
          code = minted.code;
          redraw();
        },
        (e: unknown) => {
          error = errMessage(e, "Couldn't make a code. Try again.");
          redraw();
        },
      );
    return html`<div class="resource-form">
        <p class="hint">
          Give this code to the owner of the Bot that wants to ask ${botName}. It works once, within 7 days. They still
          cannot get an answer until you approve the connection.
        </p>
        ${
          code
            ? html`<div class="copyrow">
                <code class="mono">${code}</code>
                <button
                  class="btn"
                  type="button"
                  @click=${(e: Event) => void copyText(code, e.currentTarget as HTMLButtonElement)}
                >
                  <span>Copy</span>
                </button>
              </div>`
            : nothing
        }
        ${error ? html`<p class="form-error" role="alert">${error}</p>` : nothing}
        ${!code && !error ? html`<p class="hint" role="status">Making a code…</p>` : nothing}
      </div>
      <div class="project-dialog-actions actions">
        <button class="btn primary" type="button" @click=${close}>Done</button>
      </div>`;
  });
}

export function openEndDialog(connection: Pick<Connection, "id" | "bot">, done: () => void): void {
  let error = "";
  let busy = false;
  dialogOf(`Disconnect ${connection.bot}?`, (close, redraw) => {
    const end = async (): Promise<void> => {
      busy = true;
      redraw();
      try {
        await api(`/api/bot-connections/${encodeURIComponent(connection.id)}/end`, { method: "POST", body: "{}" });
        done();
        close();
      } catch (e) {
        busy = false;
        error = errMessage(e, "Couldn't disconnect. Try again.");
        redraw();
      }
    };
    return html`<div class="resource-form">
        <p class="hint">
          Questions and drafts that are still open are discarded and nothing more is sent. Replies already sent stay
          where they are. Connecting again needs a new approval.
        </p>
        ${error ? html`<p class="form-error" role="alert">${error}</p>` : nothing}
      </div>
      <div class="project-dialog-actions actions">
        <button class="btn" type="button" @click=${close}>Cancel</button>
        <button class="btn danger" type="button" ?disabled=${busy} @click=${() => void end()}>Disconnect</button>
      </div>`;
  });
}

export const withdrawAsk = (exchangeId: string): Promise<unknown> =>
  api(`/api/bot-exchanges/${encodeURIComponent(exchangeId)}/withdraw`, { method: "POST", body: "{}" });
