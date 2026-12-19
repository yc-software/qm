import type { Attachment } from "@earendil-works/pi-web-ui";
import { ensureContexts, personalScopeId } from "./contexts";
import { allConversations } from "./conversations";
import { type CoreSession } from "./core-bridge";
import { api } from "./core-fetch";
import { saveDraft } from "./drafts";
import { openSession, replacePendingSession } from "./sessions";
import { appState } from "./shell-state";

export async function startChatIn(scopeId: string, mainChatBot?: string, restoreArchived?: boolean) {
  const { session } = await api<{ session: CoreSession }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ scopeId, mainChatBot, restoreArchived }),
  });
  return session;
}

export async function startPrivateChat(mainChatBot?: string, restoreArchived?: boolean): Promise<CoreSession> {
  await ensureContexts();
  return startChatIn(personalScopeId() ?? appState.me?.personalScope ?? "", mainChatBot, restoreArchived);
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
