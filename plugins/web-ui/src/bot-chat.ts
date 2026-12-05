import type { Attachment } from "@earendil-works/pi-web-ui";
import { rememberThreadPick } from "./composer";
import { allConversations } from "./conversations";
import { api, type CoreSession } from "./core-bridge";
import { saveDraft, storedDraft } from "./drafts";
import { openSession, replacePendingSession } from "./sessions";
import { appState } from "./shell-state";

export async function botChat(personaId: string, scopeId?: string): Promise<CoreSession> {
  const { session } = await api<{ session: CoreSession & { runtime?: { modelId?: string } } }>(
    `/api/personas/${encodeURIComponent(personaId)}/session`,
    { method: "POST", body: JSON.stringify(scopeId ? { scopeId } : {}) },
  );
  if (session.runtime?.modelId) rememberThreadPick(session.threadRef, session.runtime.modelId);
  replacePendingSession(session.threadRef, session);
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

export async function openBotChat(personaId: string, draft = "", scopeId?: string): Promise<CoreSession> {
  const session = await botChat(personaId, scopeId);
  const unsent = storedDraft(session.threadRef);
  if (draft && draft !== unsent) saveDraft(session.threadRef, [unsent, draft].filter(Boolean).join("\n\n"));
  await openSession(session);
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
  const stored = storedDraft(session.threadRef);
  saveDraft(session.threadRef, text);
  await openSession(session);
  const conversation = allConversations().find((conv) => conv.state.threadRef === session.threadRef);
  const agent = conversation?.state.agent;
  const composer = agent ? conversation?.composer : undefined;
  const typed = composer?.state.draft && composer.state.draft !== text ? composer.state.draft : stored;
  const unsent = { draft: typed === text ? "" : typed, attachments: composer?.state.attachments ?? [] };
  if (conversation && composer && agent) {
    composer.state.draft = text;
    composer.state.attachments = attachments;
    await composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
    if (conversation.state.threadRef === session.threadRef) void composer.submit();
  }
  if (!unsent.draft && !unsent.attachments.length) return;
  const kept = [unsent.draft, storedDraft(session.threadRef)].filter(Boolean).join("\n\n");
  saveDraft(session.threadRef, kept);
  if (!composer || conversation?.state.threadRef !== session.threadRef) return;
  composer.state.draft = kept;
  composer.restageAttachments(unsent.attachments, "");
  conversation.drawActiveChat(agent);
}
