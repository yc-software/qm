import { html, type TemplateResult } from "lit";
import type { CoreSession } from "./core-bridge";
import { openSession } from "./sessions";
import { subagentRows } from "./subagent-activity";
import { subagentRowTpl, type createSubagentStops } from "./subagent-row";

export function botWorkersTpl(
  botName: string,
  chat: CoreSession | null,
  workers: readonly CoreSession[] | null,
  stops: ReturnType<typeof createSubagentStops>,
): TemplateResult {
  if (!chat)
    return html`<div class="bot-chat-empty">
      ${botName} has no Workers yet. Ask it for something in Chat and it can hand parts of the job to Workers.
    </div>`;
  if (!workers) return html`<p class="hint" role="status">Loading…</p>`;
  const rows = subagentRows([chat, ...workers], chat.id);
  stops.prune(rows);
  if (!rows.length)
    return html`<div class="bot-chat-empty">
      No Workers yet. ${botName} starts them when a job is big enough to split up.
    </div>`;
  return html`<div class="subagent-list">
    ${rows.map((row) => subagentRowTpl(row, () => void openSession(row.session), stops.control(chat.id, row)))}
  </div>`;
}
