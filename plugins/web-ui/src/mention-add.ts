import { html, nothing, type TemplateResult } from "lit";
import { UserPlus, X } from "lucide";
import { reportHandledError } from "./browser-errors";
import type { MentionRow, MentionSource } from "./emoji-completion";
import { icon } from "./icons";
import { chatRoom, type ChatMember, type ChatRoom } from "./members";
import { searchInternalPeople } from "./people-results";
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
  forget(): void;
}

const OPENERS = "([{\"'";

function mentioned(draft: string, labels: Iterable<string>): string[] {
  const longestFirst = [...labels].sort((a, b) => b.length - a.length);
  const found = new Set<string>();
  for (let at = draft.indexOf("@"); at >= 0; at = draft.indexOf("@", at + 1)) {
    const before = draft[at - 1] ?? " ";
    if (before.trim() && !OPENERS.includes(before)) continue;
    const label = longestFirst.find((candidate) => draft.startsWith(candidate, at + 1));
    if (label) found.add(label);
  }
  return [...found];
}

export function createMentionAdds(chat: () => MentionChat, redraw: () => void, refocus: () => void): MentionAdds {
  const known = new Map<string, ChatMember>();
  const declined = new Set<string>();
  let thread: string | null = null;

  const forget = () => {
    known.clear();
    declined.clear();
  };
  const room = (): ChatRoom | null => {
    if (chat().threadRef !== thread) {
      thread = chat().threadRef;
      forget();
    }
    const me = appState.me;
    const { scopeId, sessionId } = chat();
    if (!me) return null;
    if (sessionId) {
      const found = chatRoom(scopeId, sessionId);
      return found?.canAdd ? found : null;
    }
    if (scopeId && scopeId !== me.personalScope) return null;
    const self = { principalId: me.user, displayName: me.displayName || me.user };
    return { scopeId, members: [self], canAdd: true, canRemove: false };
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
      const here = room();
      if (!here || !known.size) return [];
      const skip = new Set([...here.members.map((member) => member.principalId), ...declined]);
      return mentioned(draft, known.keys()).flatMap((label) => {
        const person = known.get(label)!;
        if (skip.has(person.principalId)) return [];
        skip.add(person.principalId);
        return [person];
      });
    },
    strip(people, busy) {
      if (!people.length) return nothing;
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
        <span>to this chat. They'll be able to read all of it, including earlier messages.</span>
      </div>`;
    },
  };
}
