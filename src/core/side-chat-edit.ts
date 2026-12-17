import { hasAllPeople } from "../directory/person.ts";
import { isShownReply, isUserItem, type Item } from "../sessions/items.ts";
import { replaceUnique } from "../util/text.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { announceReplyEdit, editReply, type ReplyEdit, type ReplyEditDeps } from "./reply-edit.ts";

export type SideChatSourceEdit = (oldText: string, newText: string) => Promise<{ ok: boolean; message: string }>;

interface SideChatEditDeps extends ReplyEditDeps {
  sessions: Pick<SessionStore, "get" | "getItem" | "getItems" | "participantsOfMany" | "appendEdit" | "updateSideChat">;
}

const REFUSALS: Record<Exclude<ReplyEdit, { ok: true }>["reason"], (text: string) => string> = {
  missing: (text) => `old_text does not appear in the message; copy it exactly. The message reads:\n${text}`,
  repeated: () => "old_text appears more than once in the message; include more surrounding text.",
  empty: () => "The edit would leave the message empty.",
  busy: () => "The parent conversation is in the middle of a turn; try again when it finishes.",
  conflict: (text) => `The message changed before this edit landed; nothing was changed. It now reads:\n${text}`,
};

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
  const edit = await editReply(
    deps,
    parent,
    reply,
    (text) => replaceUnique(text, oldText, newText),
    { sideChatId: sideChat.id, speakerId },
    true,
  );
  if (!edit.ok) return fail(REFUSALS[edit.reason](edit.text));
  await deps.sessions.updateSideChat(
    sideChat.id,
    shiftedAnchor(edit.before, { start: edit.at, removed: oldText.length, inserted: newText }, anchor),
  );
  announceReplyEdit(deps, parent, people.get(parent.id) ?? []);
  return { ok: true, message: "The message now reads as edited in the parent conversation." };
}
