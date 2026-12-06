import type { Attachment } from "@earendil-works/pi-web-ui";
import { rememberThreadPick } from "./composer";
import { api, type CoreSession } from "./core-bridge";
import { saveDraft, storedDraft } from "./drafts";
import { openStartedChat } from "./new-chat";
import { appState } from "./shell-state";

async function botChat(personaId: string, scopeId?: string): Promise<CoreSession> {
  const { session } = await api<{ session: CoreSession & { runtime?: { modelId?: string } } }>(
    `/api/personas/${encodeURIComponent(personaId)}/session`,
    { method: "POST", body: JSON.stringify(scopeId ? { scopeId } : {}) },
  );
  if (session.runtime?.modelId) rememberThreadPick(session.threadRef, session.runtime.modelId);
  return session;
}

export async function standingBotChat(personaId: string, scopeId: string): Promise<CoreSession | null> {
  const { session } = await api<{ session: CoreSession | null }>(
    `/api/personas/${encodeURIComponent(personaId)}/session?scopeId=${encodeURIComponent(scopeId)}`,
  );
  return session;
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
  const session = await botChat(personaId, scopeId);
  const unsent = storedDraft(session.threadRef);
  if (draft && draft !== unsent) saveDraft(session.threadRef, [unsent, draft].filter(Boolean).join("\n\n"));
  await openStartedChat(session);
  return session;
}

export const composeKey = (personaId: string, scopeId: string): string =>
  `bot-compose:${appState.me?.user ?? "anon"}:${personaId}:${scopeId}`;

export async function sendToBotChat(
  personaId: string,
  text: string,
  attachments: Attachment[] = [],
  scopeId?: string,
): Promise<void> {
  const session = await botChat(personaId, scopeId);
  const conversation = await openStartedChat(session);
  const agent = conversation?.state.agent;
  if (conversation && agent) await conversation.composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
  const sent =
    !!conversation &&
    !!agent &&
    conversation.state.threadRef === session.threadRef &&
    (await conversation.composer.sendText(text, agent, attachments, true));
  if (!sent) throw new Error(conversation?.composer.state.error || "That chat could not take the message. Try again.");
}
