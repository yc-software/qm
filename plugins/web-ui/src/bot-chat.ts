import type { Attachment } from "@earendil-works/pi-web-ui";
import { rememberThreadPick } from "./composer";
import { type CoreSession } from "./core-bridge";
import { api } from "./core-fetch";
import { openStartedChat, sendInStartedChat, startChatIn, startPrivateChat } from "./new-chat";
import { appState } from "./shell-state";

async function startPersonaChat(personaId: string, scopeId?: string): Promise<CoreSession> {
  const session = await (scopeId ? startChatIn(scopeId) : startPrivateChat());
  await wearPersona(session, personaId);
  return { ...session, personaId };
}

export async function wearPersona(session: Pick<CoreSession, "id" | "threadRef">, personaId: string | null) {
  const { persona } = await api<{ persona: { sessionModelId?: string } | null }>(
    `/api/sessions/${encodeURIComponent(session.id)}/persona`,
    { method: "PUT", body: JSON.stringify({ personaId }) },
  );
  if (persona?.sessionModelId) rememberThreadPick(session.threadRef, persona.sessionModelId);
  return persona;
}

export async function openPersonaChat(personaId: string, draft = "", scopeId?: string): Promise<CoreSession> {
  const session = await startPersonaChat(personaId, scopeId);
  await openStartedChat(session, draft);
  return session;
}

export const composeKey = (personaId: string): string => `bot-compose:${appState.me?.user ?? "anon"}:${personaId}`;

export async function sendToNewChat(personaId: string, text: string, attachments: Attachment[] = []): Promise<void> {
  await sendInStartedChat(await startPersonaChat(personaId), text, attachments);
}
