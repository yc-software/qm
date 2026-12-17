import type { HistorySystemNote } from "./core-bridge.ts";
import { charForName } from "./emoji-picker.ts";
import { goalObjectiveLabel } from "./goal-strip.ts";
import { slackPreviewText } from "./slack-text.ts";
import { samePrincipal } from "./speaker-layout.ts";

export function systemNoteText(
  note: Exclude<HistorySystemNote, { note: "members_changed" }>,
  brand: string,
): { label: string; preview: string } {
  if (note.note === "notice") return { label: note.content, preview: "" };
  if (note.note === "goal_cancelled") return { label: "Goal cancelled:", preview: goalObjectiveLabel(note.content) };
  const who = note.byAgent ? brand : (note.speaker ?? "The user");
  const action = note.action === "deleted" ? "deleted" : "edited";
  return {
    label: `${who} ${action} ${note.byAgent ? "its" : "their"} message`,
    preview: action === "deleted" ? "" : slackPreviewText(note.content, charForName),
  };
}

type MembersChanged = Extract<HistorySystemNote, { note: "members_changed" }>;

export function peopleNames(people: readonly { displayName: string }[]): string {
  return new Intl.ListFormat("en", { type: "conjunction" }).format(people.map((person) => person.displayName));
}

export function membersLeft(note: MembersChanged): boolean {
  return note.action === "removed" && note.members.every((member) => samePrincipal(member.id, note.by.id));
}

export function membersChangedText(note: MembersChanged, viewer: string | undefined): string {
  const mine = (person: { id: string }) => samePrincipal(person.id, viewer);
  const actor = mine(note.by) ? "You" : note.by.name;
  if (membersLeft(note)) return `${actor} left`;
  const named = note.members
    .toSorted((a, b) => Number(mine(b)) - Number(mine(a)))
    .map((member) => ({ displayName: mine(member) ? "you" : member.name }));
  return `${actor} ${note.action} ${peopleNames(named)}`;
}
