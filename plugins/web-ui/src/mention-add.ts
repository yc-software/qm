import { html, nothing, type TemplateResult } from "lit";
import { UserPlus, X } from "lucide";
import { reportHandledError } from "./browser-errors";
import { addMemberToProject, postProject, searchInternalPeople } from "./contexts";
import { forkSession, type CoreProject, type CoreSession } from "./core-bridge";
import type { MentionRow, MentionSource } from "./emoji-completion";
import { icon } from "./icons";
import { chatRoom, type ChatMember, type ChatRoom } from "./members";
import { mentionedLabels } from "./mention-wire";
import { appState } from "./shell-state";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

interface MentionChat {
  threadRef: string | null;
  scopeId: string | null;
  sessionId: string | null;
}

export interface MentionAdds {
  source: MentionSource;
  pending(draft: string): ChatMember[];
  strip(people: ChatMember[], busy: boolean): TemplateResult | typeof nothing;
  add(people: ChatMember[], title: string): Promise<{ project?: CoreProject; forked?: CoreSession }>;
  forget(): void;
}

export function peopleNames(people: readonly { displayName: string }[]): string {
  const names = people.map((person) => person.displayName);
  if (names.length < 3) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function mentionedOutsiders<T extends { principalId: string }>(
  draft: string,
  known: ReadonlyMap<string, T>,
  present: ReadonlySet<string>,
  declined: ReadonlySet<string>,
): T[] {
  const seen = new Set<string>();
  return mentionedLabels(draft, known.keys())
    .map((label) => known.get(label)!)
    .filter((person) => {
      if (present.has(person.principalId) || declined.has(person.principalId) || seen.has(person.principalId))
        return false;
      seen.add(person.principalId);
      return true;
    });
}

export function createMentionAdds(chat: () => MentionChat, redraw: () => void, refocus: () => void): MentionAdds {
  const known = new Map<string, ChatMember>();
  const declined = new Set<string>();
  let thread: string | null = null;
  let shared: CoreProject | null = null;

  const forget = () => {
    known.clear();
    declined.clear();
    shared = null;
  };
  const followThread = () => {
    if (chat().threadRef === thread) return;
    thread = chat().threadRef;
    forget();
  };
  const room = (): ChatRoom | null => {
    followThread();
    const found = chatRoom(chat().scopeId, redraw);
    return found && (!found.context || found.context.project) ? found : null;
  };

  const source: MentionSource = async (query) => {
    const here = room();
    if (!here) return [];
    const asked = thread;
    const q = query.trim().toLowerCase();
    const me = appState.me?.user;
    const rows = new Map<string, MentionRow>();
    const offer = (person: ChatMember) => {
      if (person.principalId === me || rows.has(person.displayName)) return;
      known.set(person.displayName, person);
      rows.set(person.displayName, {
        key: person.principalId,
        label: person.displayName,
        lead: avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl }),
      });
    };
    for (const member of here.members) if (member.displayName.toLowerCase().includes(q)) offer(member);
    if (q)
      try {
        const found = await searchInternalPeople(q);
        if (asked !== chat().threadRef) return [];
        for (const person of found) offer(person);
      } catch (error) {
        reportHandledError("web:mention_search", error);
      }
    return [...rows.values()];
  };

  return {
    source,
    forget,
    pending(draft) {
      followThread();
      const here = known.size ? room() : null;
      if (!here) return [];
      return mentionedOutsiders(draft, known, new Set(here.members.map((member) => member.principalId)), declined);
    },
    strip(people, busy) {
      const here = people.length ? room() : null;
      if (!here) return nothing;
      const project = here.context?.project;
      let tail = "to a new shared project for this chat.";
      if (project) tail = `to ${project.name}. They'll see all of its chats.`;
      else if (chat().sessionId) tail = "to a copy of this chat in a new shared project. Your original stays private.";
      return html`<div class="mention-add" role="status">
        ${icon(UserPlus, 15)}<span>Sending adds</span>
        ${people.map(
          (person) =>
            html`<span class="members-chip">
              ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
              <span dir="auto">${person.displayName}</span>
              <button
                class="chip-x"
                type="button"
                aria-label=${`Don't add ${person.displayName}`}
                ${tip("Don't add")}
                ?disabled=${busy}
                @click=${() => {
                  declined.add(person.principalId);
                  redraw();
                  refocus();
                }}
              >
                ${icon(X, 12)}
              </button>
            </span>`,
        )}
        <span dir="auto">${tail}</span>
      </div>`;
    },
    async add(people, title) {
      const here = room();
      const existing = here?.context?.project;
      const project = existing ?? (shared ??= await postProject(title || "Shared chat"));
      for (const person of people) await addMemberToProject(project.id, person.principalId);
      if (existing) return {};
      const sessionId = chat().sessionId;
      if (!sessionId) return { project };
      return { project, forked: (await forkSession(sessionId, undefined, undefined, project.id)).session };
    },
  };
}
