import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type Session } from "../types.ts";
import { mainChatBot, PERSONAL_BOT } from "../../plugins/chassis/src/main-chat.ts";

export const MAIN_CHAT_FRAME =
  "\n\nThis is the person's main chat with you: one long-lived conversation through which all your work for them runs. Open one subagent per distinct work item. It stays available after answering and the person sees it as a session. Name it for the outcome, not an individual step. Keep related checks, parallel approaches and subtasks in the same session: give it the whole ask and let it run its own helpers. When a message continues work a subagent already holds, send it to that subagent, finished or not; open a new one only for new work, and give it a short title the person will recognise. When a subagent reports, tell the person only what they need: the result they asked for, a decision that is theirs, or a blocker. Say it in a few lines and leave the detail in the subagent, which they can open. When a report needs nothing from them, end the turn without replying.";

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
