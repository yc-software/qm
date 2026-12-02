import { rememberThreadPick } from "./composer";
import { api, type CoreSession } from "./core-bridge";
import { openStartedChat, sendInStartedChat, startPrivateChat } from "./new-chat";
import { appState } from "./shell-state";

async function startPersonaChat(personaId: string): Promise<CoreSession> {
  const session = await startPrivateChat();
  const { persona } = await api<{ persona: { sessionModelId?: string } | null }>(
    `/api/sessions/${encodeURIComponent(session.id)}/persona`,
    { method: "PUT", body: JSON.stringify({ personaId }) },
  );
  if (persona?.sessionModelId) rememberThreadPick(session.threadRef, persona.sessionModelId);
  return { ...session, personaId };
}

export async function openPersonaChat(personaId: string, draft = ""): Promise<CoreSession> {
  const session = await startPersonaChat(personaId);
  await openStartedChat(session, draft);
  return session;
}

export const composeKey = (personaId: string): string => `bot-compose:${appState.me?.user ?? "anon"}:${personaId}`;

export async function sendToNewChat(personaId: string, text: string): Promise<void> {
  await sendInStartedChat(await startPersonaChat(personaId), text);
}
