import type { Attachment } from "@earendil-works/pi-web-ui";
import { ensureContexts, personalScopeId } from "./contexts";
import { allConversations } from "./conversations";
import { api, type CoreSession } from "./core-bridge";
import { saveDraft } from "./drafts";
import { openSession, replacePendingSession } from "./sessions";
import { appState } from "./shell-state";

export async function startPrivateChat(): Promise<CoreSession> {
  await ensureContexts();
  const scopeId = personalScopeId() ?? appState.me?.personalScope ?? "";
  const { session } = await api<{ session: CoreSession }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ scopeId }),
  });
  return session;
}

export async function openStartedChat(session: CoreSession, draft = "") {
  if (draft) saveDraft(session.threadRef, draft);
  replacePendingSession(session.threadRef, session);
  await openSession(session);
  return allConversations().find((conv) => conv.state.threadRef === session.threadRef);
}

export async function sendInStartedChat(
  session: CoreSession,
  draft: string,
  attachments: Attachment[] = [],
): Promise<void> {
  const conversation = await openStartedChat(session, draft);
  const agent = conversation?.state.agent;
  if (!conversation || !agent) return;
  if (attachments.length) conversation.composer.restageAttachments(attachments, "");
  await conversation.composer.refreshRuntimeSelection(conversation.state.scopeId, agent);
  if (conversation.state.threadRef === session.threadRef) void conversation.composer.submit();
}
