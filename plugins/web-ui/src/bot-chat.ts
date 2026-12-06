import type { Attachment } from "@earendil-works/pi-web-ui";
import { reportHandledError } from "./browser-errors";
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
  let reason: string | null = null;
  if (!conversation) reason = "conversation did not open";
  else if (!agent) reason = "conversation has no active agent";
  else {
    await conversation.composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
    if (conversation.state.threadRef !== session.threadRef)
      reason = `active chat changed from ${session.threadRef} to ${conversation.state.threadRef ?? "none"}`;
    else if (conversation.state.agent !== agent) reason = "conversation agent changed";
    else if (!agent.state.isStreaming && !conversation.composer.readyToSend()) reason = "composer not ready to send";
    else {
      const sent = await conversation.composer.sendText(text, agent, attachments, true);
      if (!sent) {
        if (conversation.composer.state.error) throw new Error(conversation.composer.state.error);
        reason = agent.state.isStreaming
          ? `queueMessage returned false (threadRef=${conversation.state.threadRef ?? "none"})`
          : "sendText returned false without composer error";
      }
    }
  }
  if (!reason) return;
  const detail = new Error(`sendToBotChat failed for ${personaId} (${session.threadRef}): ${reason}`);
  reportHandledError("web:bot_send", detail);
  throw new Error("That chat could not take the message. Try again.", { cause: detail });
}
