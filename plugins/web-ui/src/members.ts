import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Search, UserPlus, X } from "lucide";
import { reportHandledError } from "./browser-errors";
import { api, ApiError, type CoreSession, type HistorySystemNote } from "./core-bridge";
import { contextsState, ensureContexts, scopeTitle } from "./contexts";
import { errMessage } from "../../chassis/src/errors";
import { restoreDialogFocus } from "./dialog-focus";
import { icon } from "./icons";
import { facesShown, groupAvatarStackTpl } from "./group-avatars";
import { rememberMentionPeople } from "./mention-card";
import { startPrivateChat } from "./new-chat";
import {
  enterKeyTpl,
  memberRowTpl,
  optionRowTpl,
  peopleSearch,
  searchInternalPeople,
  suggestedPeople,
  type DirectoryMatch,
} from "./people-results";
import { appState } from "./shell-state";
import { samePrincipal } from "./speaker-layout";
import { speakerAvatar } from "./speaker-avatars";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

export interface ChatMember {
  principalId: string;
  displayName: string;
  avatarUrl?: string;
  owner?: boolean;
}

export interface ChatRoom {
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
const asked = new Set<string>();
const listeners = new Set<(left?: string) => void>();
let contextsRequested = false;

export function onChatMembersChange(listener: (left?: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(left?: string): void {
  for (const listener of listeners) listener(left);
}

const path = (sessionId: string, memberId = ""): string =>
  `/api/sessions/${encodeURIComponent(sessionId)}/participants${memberId && `/${encodeURIComponent(memberId)}`}`;

function keep(sessionId: string, chat: ChatRoom | null): ChatRoom | null {
  const left = !chat && rosters.delete(sessionId);
  if (chat) {
    rosters.set(sessionId, chat);
    rememberMentionPeople(chat.members);
  }
  changed(left ? sessionId : undefined);
  return chat;
}

function loadChatMembers(sessionId: string): Promise<ChatRoom | null> {
  const started =
    loading.get(sessionId) ??
    api<{ chat: ChatRoom }>(path(sessionId))
      .then(
        (response) => keep(sessionId, response.chat),
        (error) => {
          if (error instanceof ApiError && error.status === 404) return keep(sessionId, null);
          reportHandledError("web:chat_members", error);
          return rosters.get(sessionId) ?? null;
        },
      )
      .finally(() => loading.delete(sessionId));
  loading.set(sessionId, started);
  return started;
}

export function refreshChatMembers(sessionId: string | undefined): void {
  if (sessionId && rosters.has(sessionId)) void loadChatMembers(sessionId);
}

async function addChatMembers(sessionId: string, people: readonly ChatMember[]): Promise<ChatRoom> {
  const memberIds = people.map((person) => person.principalId);
  const response = await api<{ chat: ChatRoom }>(path(sessionId), {
    method: "POST",
    body: JSON.stringify({ memberIds, audience: memberIds }),
  });
  return keep(sessionId, response.chat)!;
}

export async function addToChat(sessionId: string | null, people: readonly ChatMember[]): Promise<CoreSession | null> {
  if (sessionId) {
    await addChatMembers(sessionId, people);
    return null;
  }
  const session = await startPrivateChat();
  await addChatMembers(session.id, people);
  return session;
}

async function removeChatMember(sessionId: string, memberId: string): Promise<ChatRoom | null> {
  const response = await api<{ chat: ChatRoom | null }>(path(sessionId, memberId), { method: "DELETE" });
  return keep(sessionId, response.chat);
}

export function peopleNames(people: readonly { displayName: string }[]): string {
  return new Intl.ListFormat("en", { type: "conjunction" }).format(people.map((person) => person.displayName));
}

export function membersChangedNoteTpl(
  note: Extract<HistorySystemNote, { note: "members_changed" }>,
  sessionId: string | null,
): TemplateResult {
  const viewer = appState.me?.user;
  const mine = (person: { id: string }) => samePrincipal(person.id, viewer);
  const left = note.action === "removed" && note.members.every((member) => samePrincipal(member.id, note.by.id));
  const actor = mine(note.by) ? "You" : note.by.name;
  const named = note.members
    .toSorted((a, b) => Number(mine(b)) - Number(mine(a)))
    .map((member) => ({ displayName: mine(member) ? "you" : member.name }));
  const people = left ? [note.by] : note.members;
  const roster = (sessionId && rosters.get(sessionId)?.members) || [];
  const drawn = new Set(facesShown(people));
  const faceOf = (person: (typeof people)[number]) => {
    const member = roster.find((m) => samePrincipal(m.principalId, person.id));
    if (member) return member.avatarUrl;
    return drawn.has(person) ? speakerAvatar(person.id) : undefined;
  };
  const faces = people.map((person) => ({
    principalId: person.id,
    displayName: person.name,
    avatarUrl: faceOf(person),
  }));
  return html`<div class="system-note members-note">
    ${groupAvatarStackTpl(faces)}<span dir="auto"
      >${left ? `${actor} left` : `${actor} ${note.action} ${peopleNames(named)}`}</span
    >
  </div>`;
}

export function readsWholeChat(who: string): string {
  return `${who} will be able to read the whole chat, including earlier messages.`;
}

function pickedChip(person: ChatMember, busy: boolean, decline: () => void): TemplateResult {
  return html`<span class="members-chip">
    ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
    <span dir="auto">${person.displayName}</span>
    <button
      class="chip-x"
      type="button"
      aria-label=${`Don't add ${person.displayName}`}
      ${tip("Don't add")}
      ?disabled=${busy}
      @click=${decline}
    >
      ${icon(X, 12)}
    </button>
  </span>`;
}

export function chatRoom(scopeId: string | null, sessionId: string | null): ChatRoom | null {
  const me = appState.me;
  if (!me) return null;
  const context = scopeId ? contextsState.list.find((c) => c.scopeId === scopeId) : undefined;
  if (scopeId && scopeId !== me.personalScope && !context && !contextsRequested && !contextsState.loaded) {
    contextsRequested = true;
    void ensureContexts().then(() => changed());
  }
  const fixed = { canAdd: false, canRemove: false, name: context && scopeTitle(context.scopeId, context.name) };
  const project = context?.project;
  if (project)
    return {
      ...fixed,
      members: project.members.map((member) => ({ ...member, owner: member.principalId === project.ownerId })),
      note: "Everyone here can see and join this project's chats.",
    };
  const self = { principalId: me.user, displayName: me.displayName || me.user };
  if (context?.groupMembers?.length)
    return { ...fixed, members: [self, ...context.groupMembers], note: "Members of this Slack conversation." };
  if (!sessionId || (context && context.kind !== "personal")) return null;
  if (!asked.has(sessionId)) {
    asked.add(sessionId);
    void loadChatMembers(sessionId);
  }
  return rosters.get(sessionId) ?? null;
}

export function membersButtonTpl(scopeId: string | null, chat: Chat): TemplateResult | typeof nothing {
  const room = chatRoom(scopeId, chat.sessionId);
  if (!room) return nothing;
  const count = room.members.length;
  const label = count === 1 ? "1 member" : `${count} members`;
  const action = room.canAdd ? "View members and add people" : "View members";
  return html`<button
    class="members-button"
    type="button"
    aria-label=${`${label}. ${action}`}
    aria-haspopup="dialog"
    ${tip(action)}
    @click=${() => openMembersDialog(scopeId, chat)}
  >
    ${groupAvatarStackTpl(room.members.slice(0, 3))}
    <span class="members-count">${count}</span>
    ${count === 1 && room.canAdd ? icon(UserPlus, 15) : nothing}
  </button>`;
}

function openMembersDialog(scopeId: string | null, chat: Chat): void {
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog");
  dialog.className = "project-dialog members-dialog";
  dialog.setAttribute("aria-labelledby", "members-heading");
  document.body.append(dialog);
  const me = appState.me?.user;
  const listId = `members-suggest-${crypto.randomUUID()}`;
  let query = "";
  let picked: DirectoryMatch[] = [];
  let suggested: DirectoryMatch[] | null = null;
  let listOpen = false;
  let active = 0;
  let busy = false;
  let error = "";
  const people = peopleSearch(
    async (term) => {
      const found = await searchInternalPeople(term);
      error = "";
      return found;
    },
    () => draw(),
    (e) => {
      reportHandledError("web:people_search", e);
      error = errMessage(e, "Couldn't search for people.");
    },
  );
  const field = () => dialog.querySelector<HTMLInputElement>("#members-search");
  const close = () => {
    people.clear();
    stopWatching();
    dialog.close();
    dialog.remove();
    restoreDialogFocus(opener, () => document.querySelector<HTMLElement>(".members-button"));
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  const openList = () => {
    listOpen = true;
    active = 0;
    suggested ??= [];
    if (!suggested.length)
      void suggestedPeople(chatRoom(scopeId, chat.sessionId)?.members.length ?? 0)
        .then((found) => {
          suggested = found;
          draw();
        })
        .catch((e: unknown) => reportHandledError("web:people_suggest", e));
    draw();
  };
  const candidates = (room: ChatRoom): DirectoryMatch[] => {
    const present = new Set([...room.members, ...picked].map((m) => m.principalId));
    const pool = query.trim() ? people.matches : (suggested ?? []);
    return pool.filter((m) => m.principalId !== me && !present.has(m.principalId));
  };
  const pick = (person: DirectoryMatch) => {
    picked = [...picked, person];
    query = "";
    people.clear();
    active = 0;
    draw();
    field()?.focus();
  };
  const change = async (work: () => Promise<ChatRoom | null>, failed: string) => {
    busy = true;
    error = "";
    listOpen = false;
    draw();
    try {
      const room = await work();
      picked = [];
      query = "";
      people.clear();
      if (!room) return;
    } catch (e) {
      reportHandledError("web:chat_members", e);
      error = errMessage(e, failed);
    }
    busy = false;
    draw();
  };
  const add = (sessionId: string) =>
    void change(() => addChatMembers(sessionId, picked), `Couldn't add ${peopleNames(picked)}.`);
  const onKeydown = (event: KeyboardEvent, room: ChatRoom, sessionId: string) => {
    if (event.isComposing) return;
    const options = listOpen ? candidates(room) : [];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!listOpen) return openList();
      if (!options.length) return;
      active = (active + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      draw();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (options[active]) pick(options[active]);
      else if (picked.length && !busy) add(sessionId);
    } else if (event.key === "Escape" && listOpen && query) {
      event.preventDefault();
      event.stopPropagation();
      listOpen = false;
      draw();
    } else if (event.key === "Backspace" && !query && picked.length) {
      picked = picked.slice(0, -1);
      draw();
    }
  };
  const suggestions = (room: ChatRoom) => {
    if (!listOpen) return nothing;
    const options = candidates(room);
    const empty = query.trim() && people.searched && !people.searching && !options.length;
    if (!options.length && !empty) return nothing;
    if (active >= options.length) active = 0;
    return html`<div
      class="slash-popover mention-completion members-suggest"
      id=${listId}
      role="listbox"
      aria-label="People"
    >
      ${
        empty
          ? html`<div class="slash-empty">No one else matches “${query.trim()}”.</div>`
          : options.map((person, index) =>
              optionRowTpl({
                id: `${listId}-${index}`,
                active: index === active,
                lead: avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl }),
                label: person.displayName,
                ...(person.principalId.includes("@") ? { detail: person.principalId.split("@")[0]! } : {}),
                end: index === active ? enterKeyTpl : nothing,
                hover: () => {
                  if (active === index) return;
                  active = index;
                  draw();
                },
                pick: () => pick(person),
              }),
            )
      }
    </div>`;
  };
  const draw = () => {
    const room = chatRoom(scopeId, chat.sessionId);
    if (!room) return close();
    const sessionId = chat.sessionId;
    const shared =
      room.members.length > 1 ? "Everyone here can read and reply in this chat." : "Only you can see this chat.";
    const removable = (m: ChatMember) =>
      !m.owner && (room.canRemove || m.principalId === me) && room.note === undefined;
    const showing = listOpen && candidates(room).length > 0;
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
          room.canAdd && sessionId
            ? html`<div class="members-picker">
                  <label class="project-member-search-row members-field">
                    ${icon(Search, 16)}
                    ${picked.map((person) =>
                      pickedChip(person, busy, () => {
                        picked = picked.filter((p) => p.principalId !== person.principalId);
                        draw();
                        field()?.focus();
                      }),
                    )}
                    <input
                      id="members-search"
                      type="text"
                      role="combobox"
                      aria-label="Add people"
                      aria-expanded=${showing}
                      aria-controls=${listId}
                      aria-activedescendant=${showing ? `${listId}-${active}` : ""}
                      placeholder=${picked.length ? "" : "Add people by name"}
                      autocomplete="off"
                      .value=${live(query)}
                      ?disabled=${busy}
                      @click=${() => !listOpen && openList()}
                      @blur=${() => {
                        listOpen = false;
                        draw();
                      }}
                      @keydown=${(event: KeyboardEvent) => onKeydown(event, room, sessionId)}
                      @input=${(event: Event) => {
                        query = (event.currentTarget as HTMLInputElement).value;
                        if (!listOpen) openList();
                        active = 0;
                        people.type(query);
                      }}
                    />
                  </label>
                  ${suggestions(room)}
                </div>
                <div class="members-add-foot">
                  <p class="members-sub">${readsWholeChat("People you add")}</p>
                  <button
                    class="btn primary"
                    type="button"
                    ?disabled=${busy || !picked.length}
                    @click=${() => add(sessionId)}
                  >
                    ${busy ? "Adding…" : "Add"}
                  </button>
                </div>`
            : nothing
        }
        <div class="project-member-list members-list">
          ${room.members.map((m) => {
            const leaving = m.principalId === me;
            const label = leaving ? "Leave this chat" : `Remove ${m.displayName}`;
            return memberRowTpl({
              ...m,
              self: leaving,
              remove:
                sessionId && removable(m)
                  ? {
                      label,
                      disabled: busy,
                      run: () => {
                        if (!window.confirm(leaving ? "Leave this chat?" : `${label} from this chat?`)) return;
                        void change(
                          () => removeChatMember(sessionId, m.principalId),
                          `Couldn't remove ${m.displayName}.`,
                        );
                      },
                    }
                  : undefined,
            });
          })}
        </div>
        ${error ? html`<div class="project-member-status error" aria-live="polite">${error}</div>` : nothing}
      `,
      dialog,
    );
  };
  const stopWatching = onChatMembersChange(() => draw());
  draw();
  dialog.showModal();
  field()?.focus();
  if (chat.sessionId) void loadChatMembers(chat.sessionId);
}
