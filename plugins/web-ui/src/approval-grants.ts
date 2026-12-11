import { html, type TemplateResult } from "lit";
import { api } from "./core-fetch";
import { fetchSessionRow, type CoreSession } from "./core-bridge";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { formatMessageTime } from "./message-time";
import { reportHandledError } from "./browser-errors";
import { sessionsReady, sessionsState, sessionTitle } from "./sessions";
import { errMessage, swallowAs } from "../../chassis/src/errors";

interface ApprovalGrant {
  id: string;
  covers: string;
  scope: "session" | "always";
  createdAt: number;
  sessionId?: string;
}

const state = {
  grants: null as ApprovalGrant[] | null,
  chats: new Map<string, CoreSession>(),
  error: "",
  revoking: new Set<string>(),
};

const chatOf = (id: string) => sessionsState.list.find((s) => s.id === id) ?? state.chats.get(id);

export async function loadApprovalGrants(redraw: () => void): Promise<void> {
  try {
    const [{ grants }] = await Promise.all([api<{ grants: ApprovalGrant[] }>("/api/approval-grants"), sessionsReady()]);
    const unlisted = new Set(grants.flatMap((g) => (g.sessionId && !chatOf(g.sessionId) ? [g.sessionId] : [])));
    const read = (id: string) => fetchSessionRow({ id }).catch(swallowAs("web-ui: approval grant chat", null));
    for (const row of await Promise.all([...unlisted].map(read))) if (row) state.chats.set(row.id, row);
    state.grants = grants;
    state.error = "";
  } catch (error) {
    reportHandledError("web:approval_grants", error);
    state.error = `Could not load your standing approvals: ${errMessage(error)}`;
  }
  redraw();
}

async function revoke(grant: ApprovalGrant, redraw: () => void): Promise<void> {
  state.revoking.add(grant.id);
  redraw();
  try {
    await api(`/api/approval-grants/${encodeURIComponent(grant.id)}`, { method: "DELETE" });
    state.grants = (state.grants ?? []).filter((g) => g.id !== grant.id);
    state.error = "";
  } catch (error) {
    reportHandledError("web:approval_grant_revoke", error);
    state.error = `Could not revoke that approval: ${errMessage(error)}`;
  }
  state.revoking.delete(grant.id);
  redraw();
}

function lasts(grant: ApprovalGrant): TemplateResult {
  const since = `since ${formatMessageTime(grant.createdAt)}`;
  if (grant.scope === "always" || !grant.sessionId) return html`Always, in every session · ${since}`;
  const session = chatOf(grant.sessionId);
  const title = session ? sessionTitle(session) : "a chat";
  return html`Only in <a href=${deepLinkPath(UI_BASE, "chats", grant.sessionId)}>${title}</a> · ${since}`;
}

function summary(grants: ApprovalGrant[]): TemplateResult | string {
  if (state.error) return html`<span class="settings-row-error">${state.error}</span>`;
  if (!state.grants) return "Loading…";
  if (!grants.length)
    return "Nothing runs without asking. Choose “This session” or “Always” on an approval card to add one.";
  return "These run without asking. Revoke one and QM asks again.";
}

export function approvalGrantRows(redraw: () => void): TemplateResult {
  const grants = [...(state.grants ?? [])].sort((a, b) => b.createdAt - a.createdAt);
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Standing approvals</div>
        <div class="settings-row-note">${summary(grants)}</div>
      </div>
    </div>
    ${grants.map(
      (grant) => html`
        <div class="settings-row">
          <div class="settings-row-copy">
            <div class="settings-row-title" dir="auto">${grant.covers}</div>
            <div class="settings-row-note">${lasts(grant)}</div>
          </div>
          <button
            class="btn settings-row-action"
            type="button"
            ?disabled=${state.revoking.has(grant.id)}
            @click=${() => void revoke(grant, redraw)}
          >
            Revoke
          </button>
        </div>
      `,
    )}
  `;
}
