import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type Session } from "../types.ts";
import type { Item } from "./items.ts";
import { clearsChat, mainChatBot, PERSONAL_BOT } from "../../plugins/chassis/src/main-chat.ts";
import { isSharedChatScope } from "../../plugins/chassis/src/shared-chat-scope.ts";
import { isWebThread } from "./session-store.ts";

function mainChatFrame(sessionLink: string | undefined): string {
  const linked = sessionLink ? `, linked as [title](${sessionLink}<sessionId>) so they can open it` : "";
  return `\n\nThis is the person's main chat with you: one long-lived conversation above every session you have with them, which they see listed beside it. "Here" and "in flight" in their questions mean all of those sessions: check them with sessions list and read as needed. Do the work here by default. For a separate session, when asked or for a long-running independent project, use sessions new with a short outcome title and the whole ask; it reports back here as a message from that session, so don't poll it. Send further work on that project to its session with sessions send_message. Relay reports and status in a line or two per session under its title${linked}, or end the turn without replying when a report needs nothing from them.`;
}

const reportsBack = (senderId: string): string =>
  `\n\nThis session was started from another conversation (session ${senderId}). Do the work and answer here as usual. When a turn that conversation asked for ends, your reply is passed back to it automatically, so don't message it yourself.`;

const SHARED_START =
  'This is a shared conversation. A session you start here with sessions new opens beside it for everyone in it to read and continue, keeps its bot and reports back here. Before you start one, tell the person that everyone in this chat will see it: say "everyone in this chat" rather than listing names. For work only they should see, use sessions fork, which stays private to them.';

export const startsSharedSessions = (session: Pick<Session, "scopeId" | "threadRef">): boolean =>
  isSharedChatScope(session.scopeId) && isWebThread(session.threadRef);

export async function sharedStartNote(
  flags: Pick<FeatureFlagStore, "enabled"> | undefined,
  principalId: string,
  session: Pick<Session, "scopeId" | "threadRef">,
): Promise<string> {
  return startsSharedSessions(session) && (await botFirstEnabled(flags, principalId)) ? SHARED_START : "";
}

export async function mainChatTurnFrame(
  flags: Pick<FeatureFlagStore, "enabled"> | undefined,
  principalId: string,
  turn: { mainChat: boolean; reportTo?: string; sessionLink?: string },
): Promise<string> {
  if (turn.mainChat) return mainChatFrame(turn.sessionLink);
  return turn.reportTo && (await botFirstEnabled(flags, principalId)) ? reportsBack(turn.reportTo) : "";
}

export function reportContext(
  input: { reportTo?: string },
  stored: Pick<Session, "spawnMeta"> | null | undefined,
  uncontextedRoot: boolean,
): { reportTo?: string; opens: boolean; context: { reportTo?: string } } {
  const reportTo = input.reportTo ?? stored?.spawnMeta?.reportTo;
  return {
    ...(reportTo ? { reportTo } : {}),
    opens: Boolean(input.reportTo && uncontextedRoot),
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
