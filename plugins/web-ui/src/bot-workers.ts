import { html, nothing, type TemplateResult } from "lit";
import { elapsedLabel } from "./bot-presence";
import type { CoreSession } from "./core-bridge";
import { listRowsTpl } from "./list-page";
import { sessionTitle } from "./sessions";
import { subagentRows, type SubagentRow } from "./subagent-activity";
import { relTime, workingWave } from "./ui";

export interface WorkerActions {
  instruct: (worker: CoreSession) => void;
  toggleDetails: (workerId: string) => void;
}

function stateLabel(row: SubagentRow, now: number): string {
  if (row.session.needsYou) return "Needs you";
  if (row.state === "waiting") return "Waiting for an answer";
  if (row.state === "working") return `Working · ${elapsedLabel(row.startedAt, now)}`;
  return row.state === "failed" ? "Stopped early" : `Done ${relTime(row.endedAt ?? row.startedAt)}`;
}

function workerRowTpl(row: SubagentRow, open: boolean, actions: WorkerActions, now: number): TemplateResult {
  const { session } = row;
  const state = session.needsYou ? "waiting" : row.state;
  let mark: TemplateResult | typeof nothing = nothing;
  if (state === "working") mark = html`<span class="bot-chat-mark">${workingWave()}</span>`;
  else if (state === "waiting") mark = html`<span class="bot-chat-dot" aria-hidden="true"></span>`;
  return html`<div class="list-row bot-worker-row" data-state=${state}>
    <div class="bot-worker-main">
      <span class="list-row-title" dir="auto">${sessionTitle(session)}</span>
      <span class="list-row-meta bot-chat-meta">
        ${mark}
        <span>${stateLabel(row, now)}</span>
      </span>
      <span class="bot-worker-actions">
        <button class="btn" type="button" @click=${() => actions.instruct(session)}>Give instructions</button>
        <button class="btn" type="button" aria-expanded=${open} @click=${() => actions.toggleDetails(session.id)}>
          Details
        </button>
      </span>
    </div>
    ${
      open
        ? html`<dl class="bot-worker-details">
            ${
              session.purpose
                ? html`<div>
                    <dt>Doing now</dt>
                    <dd dir="auto">${session.purpose}</dd>
                  </div>`
                : nothing
            }
            <div>
              <dt>Started</dt>
              <dd>${relTime(session.createdAt)}</dd>
            </div>
            <div>
              <dt>Last update</dt>
              <dd>${relTime(session.lastActivityAt ?? session.createdAt)}</dd>
            </div>
          </dl>`
        : nothing
    }
  </div>`;
}

export function botWorkersTpl(
  botName: string,
  chat: CoreSession | null,
  workers: readonly CoreSession[] | null,
  openDetails: ReadonlySet<string>,
  actions: WorkerActions,
  now = Date.now(),
): TemplateResult {
  if (!chat)
    return html`<div class="bot-chat-empty">
      ${botName} has no Workers yet. Ask it for something in Chat and it can hand parts of the job to Workers.
    </div>`;
  if (!workers) return html`<p class="hint" role="status">Loading…</p>`;
  const rows = subagentRows([chat, ...workers], chat.id);
  if (!rows.length)
    return html`<div class="bot-chat-empty">
      No Workers yet. ${botName} starts them when a job is big enough to split up.
    </div>`;
  return listRowsTpl(rows.map((row) => workerRowTpl(row, openDetails.has(row.session.id), actions, now)));
}
