import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type Session } from "../types.ts";
import type { Item } from "./items.ts";
import { clearsChat, mainChatBot, PERSONAL_BOT } from "../../plugins/chassis/src/main-chat.ts";

function mainChatFrame(sessionLink: string | undefined): string {
  const linked = sessionLink ? `, linked as [title](${sessionLink}<sessionId>) so they can open it` : "";
  return `\n\nThis is the person's main chat with you: one long-lived conversation above every session you have with them, which they see listed beside it. "Here" and "in flight" in their questions mean all of those sessions: check them with sessions list and read as needed. Keep this chat free: while you work here, anything new they send waits behind you. Answer here only what a few quick lookups settle: a fact, a decision, coordination, the status of their sessions. Everything else, including web research, coding, drafting, data pulls and any multi-step task, goes to a separate session, as does such a request arriving mid-turn: sessions new (not subagents, so they can see and open it) with a short outcome title and the whole ask in their words, plus any context from here it needs, since it starts with no history. Then end the turn with a line naming it under its title${linked}; it reports back here as a message from that session, so don't poll it. Send follow-ups on work that already has a session to that session with sessions send_message. That includes their answer or go-ahead to something a session asked, use of their Mac included: name only what they approved. Their message is passed along with it and counts there, so don't ask them to repeat it in that session; an approval card there still needs their click. Relay reports and status in a line or two per session under its title, or end the turn without replying when a report needs nothing from them.`;
}

const reportToMainChat = (mainChatId: string): string =>
  `\n\nThis session was started from the person's main chat (session ${mainChatId}). Do the work and answer here as usual. When a turn the main chat asked for ends, your reply is passed back to it automatically, so don't message the main chat yourself.`;

export async function mainChatTurnFrame(
  flags: Pick<FeatureFlagStore, "enabled"> | undefined,
  principalId: string,
  turn: { mainChat: boolean; reportTo?: string; sessionLink?: string },
): Promise<string> {
  if (turn.mainChat) return mainChatFrame(turn.sessionLink);
  return turn.reportTo && (await botFirstEnabled(flags, principalId)) ? reportToMainChat(turn.reportTo) : "";
}

export function reportContext(
  input: { reportTo?: string },
  stored: Pick<Session, "spawnMeta"> | null | undefined,
): { reportTo?: string; context: { reportTo?: string } } {
  const reportTo = input.reportTo ?? stored?.spawnMeta?.reportTo;
  return {
    ...(reportTo ? { reportTo } : {}),
    context: reportTo ? { reportTo } : {},
  };
}

export const MAIN_CHAT_CLEARED =
  "The person cleared this chat here. Treat what follows as a fresh start. Earlier entries are kept, not deleted: reopen them with history only if they ask about something from before.";

export const sinceCleared = <T extends Pick<Item, "kind" | "body">>(items: readonly T[]): T[] =>
  items.slice(items.findLastIndex(clearsChat) + 1);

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
