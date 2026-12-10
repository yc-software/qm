import type { View } from "./shell-state";

interface TitledSession {
  id: string;
  threadRef: string;
}

interface ActiveConversation {
  openingKey: string | null;
  sessionId: string | null;
  threadRef: string | null;
}

export function brandName(): string {
  if (typeof document === "undefined") return "QM";
  return document.querySelector<HTMLMetaElement>('meta[name="brand-self-label"]')?.content || "QM";
}

export const productTitle = (): string => `${brandName()} · Web`;

const VIEW_TITLES: Record<View, string> = {
  chats: "Chats",
  inbox: "Inbox",
  calendar: "Calendar",
  app: "App",
  contexts: "Contexts",
  crons: "Crons",
  loops: "Loops",
  webhooks: "Webhooks",
  files: "Files",
  keychain: "Keychain",
  apps: "Apps",
  memory: "Memory",
  skills: "Skills",
  personas: "Bots",
  meetings: "Meetings",
  settings: "Settings",
};

export function documentTitle(view?: View, conversationTitle?: string | null, conversationOpen = false): string {
  const title =
    view === "chats" && conversationOpen ? conversationTitle?.trim() || "New chat" : view && VIEW_TITLES[view];
  return title ? `${title} · ${productTitle()}` : productTitle();
}

export function updateDocumentTitle(view?: View, conversationTitle?: string | null, conversationOpen = false): void {
  document.title = documentTitle(view, conversationTitle, conversationOpen);
}

export function activeSessionForDocumentTitle<T extends TitledSession>(
  sessions: T[],
  active: ActiveConversation,
): T | undefined {
  if (active.openingKey) return sessions.find((session) => session.id === active.openingKey);
  return sessions.find(
    (session) => session.id === active.sessionId || (!active.sessionId && session.threadRef === active.threadRef),
  );
}
