import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type Session } from "../types.ts";
import { uiStateId, type PersistedUiState, type UiStateStore } from "../surfaces/ui-state.ts";

export const MAIN_CHATS_KEY = "bot-first-threads";
const PERSONAL_BOT_KEY = "personal";

export const MAIN_CHAT_FRAME =
  "\n\nThis is the person's main chat with you: one long-lived conversation through which all your work for them runs. Delegate even a single command. Open one subagent per distinct work item. It stays available after answering and the person sees it as a session. Name it for the outcome, not an individual step. Keep related checks, parallel approaches and subtasks in the same session: give it the whole ask and let it run its own helpers. For example, a release review is one session, not a session per reviewer. When a message continues work a subagent already holds, send it to that subagent, finished or not; open a new one only for new work, and give it a short title the person will recognise. When a subagent reports, tell the person only what they need: the result they asked for, a decision that is theirs, or a blocker. Say it in a few lines and leave the detail in the subagent, which they can open. When a report needs nothing from them, end the turn without replying.";

interface MainChatDeps {
  uiState?: Pick<UiStateStore, "get" | "update" | "insertIfAbsent">;
  featureFlags?: Pick<FeatureFlagStore, "enabled">;
  sessions: { getForParticipant(sessionId: string, principalId: string): Promise<Session | null> };
}

function mainChatKey(session: Pick<Session, "personaId">): string {
  return session.personaId ?? PERSONAL_BOT_KEY;
}

function mainChatsOf(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function eligibleMainChat(session: Session | null, principalId: string, key: string): session is Session {
  return (
    !!session &&
    session.type === "dm" &&
    session.scopeId === personalScope(principalId) &&
    !session.parentSessionId &&
    !session.sideChat &&
    !session.ephemeral &&
    mainChatKey(session) === key
  );
}

async function activeMainChat(deps: MainChatDeps, principalId: string, sessionId: string, key: string) {
  const session = await deps.sessions.getForParticipant(sessionId, principalId);
  return eligibleMainChat(session, principalId, key) && !session.archived;
}

export async function botFirstEnabled(deps: Pick<MainChatDeps, "featureFlags">, principalId: string): Promise<boolean> {
  return (await deps.featureFlags?.enabled("bot-first", personalScope(principalId))) === true;
}

export async function isMainChat(deps: MainChatDeps, principalId: string, session: Session): Promise<boolean> {
  const key = mainChatKey(session);
  if (!deps.uiState || !eligibleMainChat(session, principalId, key)) return false;
  if (!(await botFirstEnabled(deps, principalId))) return false;
  const chats = mainChatsOf((await deps.uiState.get(uiStateId(principalId, MAIN_CHATS_KEY)))?.value);
  return chats[key] === session.id && (await activeMainChat(deps, principalId, session.id, key));
}

type BindResult = { sessionId: string; updatedAt: number } | null;

export async function bindMainChat(
  deps: MainChatDeps & { uiState: Pick<UiStateStore, "get" | "update" | "insertIfAbsent"> },
  principalId: string,
  key: string,
  sessionId: string,
): Promise<BindResult> {
  if (!(await activeMainChat(deps, principalId, sessionId, key))) return null;
  const id = uiStateId(principalId, MAIN_CHATS_KEY);
  for (;;) {
    const current = await deps.uiState.get(id);
    const chats = mainChatsOf(current?.value);
    const existing = chats[key];
    if (existing === sessionId) return { sessionId, updatedAt: current!.updatedAt };
    if (existing && (await activeMainChat(deps, principalId, existing, key)))
      return { sessionId: existing, updatedAt: current!.updatedAt };
    const next = (base: PersistedUiState | null): PersistedUiState => ({
      value: { ...mainChatsOf(base?.value), [key]: sessionId },
      updatedAt: Math.max(Date.now(), (base?.updatedAt ?? 0) + 1),
    });
    if (!current) {
      const fresh = next(null);
      if (await deps.uiState.insertIfAbsent(id, fresh)) return { sessionId, updatedAt: fresh.updatedAt };
      continue;
    }
    let raced = false;
    const written = await deps.uiState.update(id, (stored) => {
      if (mainChatsOf(stored.value)[key] !== existing) {
        raced = true;
        return stored;
      }
      return next(stored);
    });
    if (written && !raced) return { sessionId, updatedAt: written.updatedAt };
  }
}
