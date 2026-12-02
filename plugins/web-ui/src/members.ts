import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Search, UserPlus, X } from "lucide";
import { api } from "./core-bridge";
import { contextsState, ensureContexts, searchInternalPeople } from "./contexts";
import { errMessage } from "../../chassis/src/errors";
import { restoreDialogFocus } from "./dialog-focus";
import { icon } from "./icons";
import { peopleResults, type DirectoryMatch } from "./people-results";
import { appState } from "./shell-state";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

export interface ChatMember {
  principalId: string;
  displayName: string;
  avatarUrl?: string;
  owner?: boolean;
}

export interface ChatRoom {
  scopeId: string | null;
  members: ChatMember[];
  canAdd: boolean;
  canRemove: boolean;
  name?: string | null;
  note?: string;
}

interface Chat {
  sessionId: string | null;
  title: string;
}

const rosters = new Map<string, ChatRoom>();
const loading = new Map<string, Promise<ChatRoom | null>>();
const redraws = new Map<string, () => void>();
const asked = new Set<string>();
let contextsRequested = false;

const path = (sessionId: string, memberId = ""): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/participants${memberId && `/${encodeURIComponent(memberId)}`}`;

function keep(sessionId: string, chat: ChatRoom | null): ChatRoom | null {
  if (chat) rosters.set(sessionId, chat);
  else rosters.delete(sessionId);
  redraws.get(sessionId)?.();
  return chat;
}

function loadChatMembers(sessionId: string): Promise<ChatRoom | null> {
  const started =
    loading.get(sessionId) ??
    api<{ chat: ChatRoom }>(path(sessionId))
      .then(
        (response) => keep(sessionId, response.chat),
        () => rosters.get(sessionId) ?? null,
      )
      .finally(() => loading.delete(sessionId));
  loading.set(sessionId, started);
  return started;
}

export function refreshChatMembers(sessionId: string | undefined): void {
  if (sessionId && rosters.has(sessionId)) void loadChatMembers(sessionId);
}

export async function addChatMembers(sessionId: string, people: readonly ChatMember[]): Promise<ChatRoom> {
  const memberIds = people.map((person) => person.principalId);
  const response = await api<{ chat: ChatRoom }>(path(sessionId), {
    method: "POST",
    body: JSON.stringify({ memberIds, audience: memberIds }),
  });
  return keep(sessionId, response.chat)!;
}

async function removeChatMember(sessionId: string, memberId: string): Promise<ChatRoom | null> {
  const response = await api<{ chat: ChatRoom | null }>(path(sessionId, memberId), { method: "DELETE" });
  return keep(sessionId, response.chat);
}

export function peopleNames(people: readonly { displayName: string }[]): string {
  return new Intl.ListFormat("en", { type: "conjunction" }).format(people.map((person) => person.displayName));
}

function whoWillRead(people: readonly { displayName: string }[]): string {
  return `${peopleNames(people)} will be able to read this whole chat, including its earlier messages.`;
}

export function chatRoom(scopeId: string | null, sessionId: string | null, redraw: () => void): ChatRoom | null {
  const me = appState.me;
  if (!me) return null;
  const context = scopeId ? contextsState.list.find((c) => c.scopeId === scopeId) : undefined;
  if (scopeId && scopeId !== me.personalScope && !context && !contextsRequested && !contextsState.loaded) {
    contextsRequested = true;
    void ensureContexts().then(redraw);
  }
  const fixed = { scopeId, canAdd: false, canRemove: false, name: context?.name };
  if (context?.project)
    return { ...fixed, members: context.project.members, note: "Everyone here can see and join this project's chats." };
  const self = { principalId: me.user, displayName: me.displayName || me.user };
  if (context?.groupMembers?.length)
    return { ...fixed, members: [self, ...context.groupMembers], note: "Members of this Slack conversation." };
  if (!sessionId || (context && context.kind !== "personal")) return null;
  redraws.set(sessionId, redraw);
  if (!asked.has(sessionId)) {
    asked.add(sessionId);
    void loadChatMembers(sessionId);
  }
  return rosters.get(sessionId) ?? null;
}

export function membersButtonTpl(
  scopeId: string | null,
  chat: Chat,
  redraw: () => void,
): TemplateResult | typeof nothing {
  const room = chatRoom(scopeId, chat.sessionId, redraw);
  if (!room) return nothing;
  const count = room.members.length;
  const label = count === 1 ? "1 member" : `${count} members`;
  return html`<button
    class="members-button"
    type="button"
    aria-label=${`${label}. View members and add people`}
    aria-haspopup="dialog"
    ${tip("View members and add people")}
    @click=${() => openMembersDialog(scopeId, chat, redraw)}
  >
    <span class="group-avatar-stack">
      ${room.members
        .slice(0, 3)
        .map((m) => avatarTpl({ key: m.principalId, name: m.displayName, avatarUrl: m.avatarUrl }))}
    </span>
    <span class="members-count">${count}</span>
    ${count === 1 && room.canAdd ? icon(UserPlus, 15) : nothing}
  </button>`;
}

function openMembersDialog(scopeId: string | null, chat: Chat, redraw: () => void): void {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog members-dialog";
  dialog.setAttribute("aria-labelledby", "members-heading");
  document.body.append(dialog);
  const me = appState.me?.user;
  let adding = false;
  let query = "";
  let matches: DirectoryMatch[] = [];
  let picked: DirectoryMatch[] = [];
  let searching = false;
  let busy = false;
  let error = "";
  let searchSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    clearTimeout(timer);
    dialog.close();
    dialog.remove();
    redraw();
    restoreDialogFocus(opener, () => document.querySelector<HTMLElement>(".members-button"));
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  const search = async () => {
    const q = query.trim();
    const seq = ++searchSeq;
    if (q.length < 2) {
      matches = [];
      searching = false;
      draw();
      return;
    }
    searching = true;
    draw();
    try {
      const found = await searchInternalPeople(q);
      if (seq !== searchSeq) return;
      matches = found;
      error = "";
    } catch (e) {
      if (seq !== searchSeq) return;
      error = errMessage(e, "Couldn't search for people.");
    } finally {
      if (seq === searchSeq) {
        searching = false;
        draw();
      }
    }
  };
  const change = async (work: () => Promise<ChatRoom | null>, failed: string) => {
    busy = true;
    error = "";
    draw();
    try {
      const room = await work();
      picked = [];
      adding = false;
      query = "";
      matches = [];
      searchSeq++;
      if (!room) {
        close();
        const { refreshSessions, startNewChat } = await import("./sessions");
        startNewChat();
        return void refreshSessions();
      }
    } catch (e) {
      error = errMessage(e, failed);
    }
    busy = false;
    draw();
  };
  const draw = () => {
    const room = chatRoom(scopeId, chat.sessionId, draw);
    if (!room) return close();
    const sessionId = chat.sessionId;
    const present = new Set([...room.members, ...picked].map((m) => m.principalId));
    const fresh = matches.filter((m) => !present.has(m.principalId));
    const shared =
      room.members.length > 1 ? "Everyone here can read and reply in this chat." : "Only you can see this chat.";
    const removable = (m: ChatMember) =>
      !m.owner && (room.canRemove || m.principalId === me) && room.note === undefined;
    render(
      html`
        <div class="project-dialog-head">
          <div>
            <h2 id="members-heading" dir="auto">${room.name || chat.title || "This chat"}</h2>
            <p class="members-sub">${room.note ?? shared}</p>
          </div>
          <button class="project-icon-button" type="button" aria-label="Close" ${tip("Close")} @click=${close}>
            ${icon(X, 16)}
          </button>
        </div>
        ${
          adding
            ? html`<form
                class="members-add"
                @submit=${(event: SubmitEvent) => {
                  event.preventDefault();
                  clearTimeout(timer);
                  void search();
                }}
              >
                <div class="project-member-search-row">
                  ${icon(Search, 16)}<input
                    id="members-search"
                    type="search"
                    aria-label="Add people"
                    placeholder="Search by name or handle"
                    autocomplete="off"
                    .value=${live(query)}
                    ?disabled=${busy}
                    @input=${(event: Event) => {
                      query = (event.currentTarget as HTMLInputElement).value;
                      clearTimeout(timer);
                      timer = setTimeout(() => void search(), 200);
                    }}
                  />
                </div>
                ${peopleResults(fresh, busy, (person) => {
                  picked = [...picked, person];
                  query = "";
                  matches = [];
                  searchSeq++;
                  draw();
                  dialog.querySelector<HTMLInputElement>("#members-search")?.focus();
                })}
                ${searching ? html`<div class="project-member-status">Searching…</div>` : nothing}
              </form>`
            : nothing
        }
        ${
          picked.length && sessionId
            ? html`<div class="members-picked">
                  ${picked.map(
                    (person) =>
                      html`<span class="members-chip">
                        ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
                        <span dir="auto">${person.displayName}</span>
                        <button
                          class="chip-x"
                          type="button"
                          aria-label=${`Don't add ${person.displayName}`}
                          ?disabled=${busy}
                          @click=${() => {
                            picked = picked.filter((p) => p.principalId !== person.principalId);
                            draw();
                          }}
                        >
                          ${icon(X, 12)}
                        </button>
                      </span>`,
                  )}
                </div>
                <p class="members-sub">${whoWillRead(picked)}</p>
                <div class="project-dialog-actions">
                  <button
                    class="btn primary"
                    type="button"
                    ?disabled=${busy}
                    @click=${() =>
                      void change(() => addChatMembers(sessionId, picked), `Couldn't add ${peopleNames(picked)}.`)}
                  >
                    ${busy ? "Adding…" : "Add to chat"}
                  </button>
                </div>`
            : nothing
        }
        <div class="project-member-list members-list">
          ${
            room.canAdd && !adding
              ? html`<button
                  class="project-member-row members-add-row"
                  type="button"
                  @click=${() => {
                    adding = true;
                    draw();
                    dialog.querySelector<HTMLInputElement>("#members-search")?.focus();
                  }}
                >
                  <span class="members-add-glyph">${icon(UserPlus, 18)}</span>
                  <span class="project-member-name">Add people</span>
                </button>`
              : nothing
          }
          ${room.members.map(
            (m) =>
              html`<div class="project-member-row">
                ${avatarTpl({ key: m.principalId, name: m.displayName, avatarUrl: m.avatarUrl })}
                <span class="project-member-name" dir="auto"
                  >${m.displayName}${m.principalId === me ? html` <span class="members-you">(you)</span>` : nothing}</span
                >
                ${m.owner ? html`<span class="badge">Owner</span>` : nothing}
                ${
                  sessionId && removable(m)
                    ? html`<button
                        class="btn"
                        type="button"
                        ?disabled=${busy}
                        @click=${() =>
                          void change(
                            () => removeChatMember(sessionId, m.principalId),
                            `Couldn't remove ${m.displayName}.`,
                          )}
                      >
                        ${m.principalId === me ? "Leave" : "Remove"}
                      </button>`
                    : nothing
                }
              </div>`,
          )}
        </div>
        ${error ? html`<div class="project-member-status error" aria-live="polite">${error}</div>` : nothing}
      `,
      dialog,
    );
  };
  draw();
  dialog.showModal();
  if (chat.sessionId) void loadChatMembers(chat.sessionId);
}
