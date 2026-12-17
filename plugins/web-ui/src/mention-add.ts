import { html, render } from "lit";
import { X } from "lucide";
import { reportHandledError } from "./browser-errors";
import type { MentionRow, MentionSource } from "./emoji-completion";
import { icon } from "./icons";
import { chatRoom, readsWholeChat, type ChatMember, type ChatRoom } from "./members";
import { peopleNames } from "./system-note-text";
import { rememberMentionPeople } from "./mention-card";
import { mentions, mentionWire, toSlackWire } from "./mention-wire";
import { searchInternalPeople, suggestedPeople, type DirectoryMatch } from "./people-results";
import { appState } from "./shell-state";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

interface MentionChat {
  threadRef: string | null;
  scopeId: string | null;
  sessionId: string | null;
}

type AddAnswer = "add" | "skip" | "cancel";

export interface MentionAdds {
  source: MentionSource;
  pending(draft: string): ChatMember[];
  wire(text: string): string;
  confirm(people: ChatMember[]): Promise<AddAnswer>;
  forget(): void;
}

function askToAdd(people: ChatMember[], earlier: boolean, backOut: () => void): Promise<AddAnswer> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "project-dialog mention-add-dialog";
    dialog.setAttribute("aria-labelledby", "mention-add-heading");
    document.body.append(dialog);
    const answer = (choice: AddAnswer) => {
      dialog.close();
      dialog.remove();
      if (choice === "cancel") backOut();
      resolve(choice);
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      answer("cancel");
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) answer("cancel");
    });
    render(
      html`<div class="project-dialog-head">
          <div><h2 id="mention-add-heading" dir="auto">Add ${peopleNames(people)} to this chat?</h2></div>
          <button
            class="project-icon-button"
            type="button"
            aria-label="Cancel"
            ${tip("Cancel")}
            @click=${() => answer("cancel")}
          >
            ${icon(X, 16)}
          </button>
        </div>
        <p>${earlier ? readsWholeChat("They") : "They will be able to read and reply in this chat."}</p>
        <div class="project-dialog-actions">
          <button class="btn" type="button" @click=${() => answer("skip")}>Send without adding</button>
          <button class="btn primary" type="button" @click=${() => answer("add")}>Add and send</button>
        </div>`,
      dialog,
    );
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>(".btn.primary")!.focus();
  });
}

export function createMentionAdds(chat: () => MentionChat, refocus: () => void): MentionAdds {
  const known = new Map<string, ChatMember>();
  const declined = new Set<string>();
  let thread: string | null = null;
  let likely: Promise<DirectoryMatch[]> | null = null;

  const forget = () => {
    declined.clear();
    likely = null;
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
    return { members: [self], canAdd: true, canRemove: false };
  };

  const source: MentionSource = async (query) => {
    const here = room();
    if (!here) return [];
    const asked = thread;
    const q = query.trim().toLowerCase();
    const me = appState.me?.user;
    const inChat = new Set(here.members.map((member) => member.principalId));
    const rows = new Map<string, MentionRow>();
    const offer = (person: ChatMember) => {
      const named = ` ${person.displayName} ${person.principalId}`.toLowerCase();
      if (person.principalId === me || rows.has(person.displayName) || !named.includes(` ${q}`)) return;
      rememberMentionPeople([person]);
      rows.set(person.displayName, {
        key: person.principalId,
        label: person.displayName,
        lead: avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl }),
        ...(person.principalId.includes("@") ? { detail: person.principalId.split("@")[0] } : {}),
        ...(inChat.has(person.principalId) ? {} : { status: "Not in this chat" }),
        picked: () => known.set(person.displayName, person),
      });
    };
    for (const member of here.members) offer(member);
    try {
      likely ??= suggestedPeople(here.members.length);
      const [suggested, found] = await Promise.all([likely, q ? searchInternalPeople(q) : []]);
      if (asked !== chat().threadRef) return [];
      for (const person of [...suggested, ...found]) offer(person);
    } catch (error) {
      likely = null;
      reportHandledError("web:mention_search", error);
    }
    return [...rows.values()];
  };

  return {
    source,
    forget,
    pending(draft) {
      if (!known.size) return [];
      const here = room();
      if (!here) return [];
      const skip = new Set([...here.members.map((member) => member.principalId), ...declined]);
      return mentions(draft, known.keys()).flatMap(({ label }) => {
        const person = known.get(label)!;
        if (skip.has(person.principalId)) return [];
        skip.add(person.principalId);
        return [person];
      });
    },
    wire(text) {
      if (!known.size) return text;
      const wires = new Map([...known].map(([label, person]) => [label, mentionWire(person.principalId, label)]));
      return toSlackWire(text, wires);
    },
    async confirm(people) {
      const choice = await askToAdd(people, Boolean(chat().sessionId), refocus);
      if (choice === "skip") for (const person of people) declined.add(person.principalId);
      return choice;
    },
  };
}
