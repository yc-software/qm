import type { HistorySystemNote } from "./core-bridge.ts";
import { charForName } from "./emoji-picker.ts";
import { goalObjectiveLabel } from "./goal-strip.ts";
import { slackPreviewText } from "./slack-text.ts";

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
