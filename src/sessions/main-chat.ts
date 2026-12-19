import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type Session } from "../types.ts";
import type { Item } from "./items.ts";
import { mainChatBot, PERSONAL_BOT } from "../../plugins/chassis/src/main-chat.ts";
import { xmlEscape } from "../util/message-tag.ts";
import { snippet } from "../util/text.ts";

export function mainChatFrame(sessionLink: string | undefined): string {
  const linked = sessionLink ? `, linked as [title](${sessionLink}<sessionId>) so they can open it` : "";
  return `\n\nThis is the person's main chat with you: one long-lived conversation that sits above every session you have with them. They see those sessions listed beside this chat, and each turn notes the ones that are active or unread; "here" and "in flight" in their questions mean all of them, never this chat alone. Do the work here by default, using your tools as in any chat. If the person asks for a separate session or a long-running, independent project would benefit from its own thread, use sessions new with a short outcome title and the whole ask. It reports back here; don't poll it. Answer questions about existing work directly, reading the session as needed. Send further work on that same project to its session with sessions send_message unless the person wants it handled here. Summarize status and reports in a line or two per session under its title${linked}; give more detail when asked. When a report needs nothing from them, end the turn without replying.`;
}

export const reportToMainChat = (mainChatId: string): string =>
  `\n\nThis session was started from the person's main chat. Do the work and answer here as usual. When you have a result, need a decision from them, or are blocked, also tell the main chat in a line or two with sessions send_message (target ${mainChatId}, wake true); the detail stays here.`;

export const MAIN_CHAT_CLEARED =
  "The person cleared this chat here. Treat what follows as a fresh start. Earlier entries are kept, not deleted: reopen them with history only if they ask about something from before.";

export const clearsChat = (item: Pick<Item, "kind" | "body">): boolean =>
  item.kind === "ContextCompaction" && item.body.mode === "cleared";

export const sinceCleared = <T extends Pick<Item, "kind" | "body">>(items: readonly T[]): T[] =>
  items.slice(items.findLastIndex(clearsChat) + 1);

const stateOf = (session: Session): string | undefined => {
  if (session.awaitingInput || session.subagents?.waiting) return "waiting on them";
  if (session.working || session.subagents?.running) return "working";
  return session.unread ? "replied, unread" : undefined;
};

export function botSessionsNote(sessions: readonly Session[]): string {
  const lines = sessions.flatMap((session) => {
    const state = stateOf(session);
    return state ? [`- ${snippet(session.title?.trim() || "Untitled", 80)} (${session.id}) — ${state}`] : [];
  });
  if (!lines.length) return "";
  return xmlEscape(["The person's other sessions with you that are active or unread:", ...lines].join("\n"));
}

export async function botFirstEnabled(
  flags: Pick<FeatureFlagStore, "enabled"> | undefined,
  principalId: string,
): Promise<boolean> {
  return (await flags?.enabled("bot-first", personalScope(principalId))) === true;
}

type MainChatCandidate = Pick<Session, "threadRef" | "type" | "scopeId" | "parentSessionId">;

export function ownsMainChat(principalId: string, session: MainChatCandidate, personaId: string | undefined): boolean {
  return (
    mainChatBot(session.threadRef, principalId) === (personaId ?? PERSONAL_BOT) &&
    session.type === "dm" &&
    session.scopeId === personalScope(principalId) &&
    !session.parentSessionId
  );
}

export async function isMainChat(
  flags: Pick<FeatureFlagStore, "enabled"> | undefined,
  principalId: string,
  session: MainChatCandidate,
  personaId: string | undefined,
): Promise<boolean> {
  return ownsMainChat(principalId, session, personaId) && (await botFirstEnabled(flags, principalId));
}
