import type { Attachment } from "@earendil-works/pi-web-ui";
import { rememberThreadPick } from "./composer";
import { ensureContexts, personalScopeId } from "./contexts";
import { allConversations } from "./conversations";
import { api, type CoreSession } from "./core-bridge";
import { saveDraft } from "./drafts";
import { openSession, replacePendingSession } from "./sessions";
import { appState } from "./shell-state";

async function startPersonaChat(personaId: string): Promise<CoreSession> {
  await ensureContexts();
  const scopeId = personalScopeId() ?? appState.me?.personalScope ?? "";
  const { session } = await api<{ session: CoreSession }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ scopeId }),
  });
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

export async function openPersonaChat(personaId: string, draft = ""): Promise<CoreSession> {
  const session = await startPersonaChat(personaId);
  if (draft) saveDraft(session.threadRef, draft);
  replacePendingSession(session.threadRef, session);
  await openSession(session);
  return session;
}

export const composeKey = (personaId: string): string => `bot-compose:${appState.me?.user ?? "anon"}:${personaId}`;

export async function sendToNewChat(personaId: string, text: string, attachments: Attachment[] = []): Promise<void> {
  const session = await openPersonaChat(personaId, text);
  const conversation = allConversations().find((conv) => conv.state.threadRef === session.threadRef);
  const agent = conversation?.state.agent;
  if (!conversation || !agent) return;
  if (attachments.length) conversation.composer.restageAttachments(attachments, "");
  await conversation.composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
  if (conversation.state.threadRef === session.threadRef) void conversation.composer.submit();
}
