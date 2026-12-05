import { hasAllPeople } from "../directory/person.ts";
import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import { isShownReply, isUserItem, type Item } from "../sessions/items.ts";
import { currentVersions } from "../sessions/message-revisions.ts";
import { replaceUnique } from "../util/text.ts";
import type { SessionStore } from "../sessions/session-store.ts";

export type SideChatSourceEdit = (oldText: string, newText: string) => Promise<{ ok: boolean; message: string }>;

interface SideChatEditDeps {
  sessions: Pick<SessionStore, "get" | "getItem" | "getItems" | "participantsOfMany" | "appendEdit" | "updateSideChat">;
  runs: Pick<RunStore, "inFlightForThread">;
  states?: SessionStateBus;
}

function occurrenceAt(text: string, quote: string, occurrence: number): number {
  let at = -1;
  for (let index = 0; index <= occurrence; index++) {
    at = text.indexOf(quote, at + 1);
    if (at < 0) return -1;
  }
  return at;
}

function occurrencesBefore(text: string, quote: string, end: number): number {
  let count = 0;
  for (let at = text.indexOf(quote); at >= 0 && at < end; at = text.indexOf(quote, at + 1)) count++;
  return count;
}

export function shiftedAnchor(
  text: string,
  edit: { start: number; removed: number; inserted: string },
  anchor: { quote: string; occurrence: number },
): { quote: string; occurrence: number } {
  const at = occurrenceAt(text, anchor.quote, anchor.occurrence);
  if (at < 0) return anchor;
  const edited = text.slice(0, edit.start) + edit.inserted + text.slice(edit.start + edit.removed);
  const editEnd = edit.start + edit.removed;
  const delta = edit.inserted.length - edit.removed;
  const end = at + anchor.quote.length;
  let from = at;
  let to = end;
  if (at >= editEnd) {
    from += delta;
    to += delta;
  } else if (end > edit.start) {
    from = Math.min(at, edit.start);
    to = Math.max(end, editEnd) + delta;
  }
  const span = edited.slice(from, to);
  const quote = span.trim();
  if (!quote) return anchor;
  return { quote, occurrence: occurrencesBefore(edited, quote, from + span.indexOf(quote)) };
}

export async function anchoredReply(sessions: Pick<SessionStore, "getItems">, entry: Item): Promise<Item | undefined> {
  if (isShownReply(entry)) return entry;
  if (!entry.turnId || isUserItem(entry)) return undefined;
  const after = await sessions.getItems(entry.sessionId, {
    sinceSeq: entry.seq,
    turnId: entry.turnId,
    messagesOnly: true,
  });
  return after.find(isShownReply);
}

export async function editSideChatSource(
  deps: SideChatEditDeps,
  sideChatId: string,
  speakerId: string,
  oldText: string,
  newText: string,
): Promise<{ ok: boolean; message: string }> {
  const fail = (message: string) => ({ ok: false, message });
  const sideChat = await deps.sessions.get(sideChatId);
  const anchor = sideChat?.sideChat;
  const parentId = sideChat?.forkedFrom?.sessionId;
  if (!sideChat || !anchor || anchor.expanded || !parentId)
    return fail("Only a side chat can edit the message it was opened on.");
  const parent = await deps.sessions.get(parentId);
  if (!parent || parent.scopeId !== sideChat.scopeId) return fail("The parent conversation is no longer available.");
  if (parent.surface !== "web") return fail("Only messages in app conversations can be edited from a side chat.");
  const people = await deps.sessions.participantsOfMany([parent.id, sideChat.id]);
  if (!hasAllPeople(people.get(parent.id) ?? [], people.get(sideChat.id) ?? []))
    return fail("Someone in this side chat cannot see the parent conversation, so its message stays as it is.");
  const entry = await deps.sessions.getItem(parent.id, anchor.entrySeq);
  const reply = entry && (await anchoredReply(deps.sessions, entry));
  if (!reply)
    return fail("This side chat was opened on a message that isn't your reply; only your replies can be edited.");
  const currentVersion = async () => (await currentVersions(deps.sessions, parent.id, [reply])).get(reply.seq)!;
  const version = await currentVersion();
  const text = version.text;
  const replaced = replaceUnique(text, oldText, newText);
  if (!replaced.ok)
    return fail(
      replaced.reason === "missing"
        ? `old_text does not appear in the message; copy it exactly. The message reads:\n${text}`
        : "old_text appears more than once in the message; include more surrounding text.",
    );
  const { at: start, text: edited } = replaced;
  if (!edited.trim()) return fail("The edit would leave the message empty.");
  if (await hasRunningRun(deps.runs, parent.threadRef))
    return fail("The parent conversation is in the middle of a turn; try again when it finishes.");
  const recorded = await deps.sessions.appendEdit(
    { sessionId: parent.id },
    {
      kind: "Retraction",
      targetSeq: reply.seq,
      body: {
        action: "edited",
        text: edited,
        replaces: version.seq,
        sourceRole: "agent",
        sideChatId: sideChat.id,
        speakerId,
      },
    },
    version.seq,
  );
  if (!recorded) {
    const latest = await currentVersion();
    return fail(`The message changed before this edit landed; nothing was changed. It now reads:\n${latest.text}`);
  }
  await deps.sessions.updateSideChat(
    sideChat.id,
    shiftedAnchor(text, { start, removed: oldText.length, inserted: newText }, anchor),
  );
  deps.states?.emit({
    threadRef: parent.threadRef,
    sessionId: parent.id,
    state: "idle",
    at: Date.now(),
    participants: people.get(parent.id) ?? [],
  });
  return { ok: true, message: "The message now reads as edited in the parent conversation." };
}
