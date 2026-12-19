export const PERSONAL_BOT = "personal";
export const SHARED_BOT = "shared";
export const BOT_OVERVIEW = "overview";
export const MAIN_CHAT_TITLE = "Main chat";

export function mainChatThreadRef(user: string, bot: string): string {
  return `web:${user}:main:${bot}`;
}

export function mainChatBot(threadRef: string | null | undefined, user: string | null | undefined): string | null {
  if (!threadRef || !user) return null;
  const prefix = mainChatThreadRef(user, "");
  if (!threadRef.startsWith(prefix)) return null;
  const bot = threadRef.slice(prefix.length);
  return bot && bot !== SHARED_BOT && bot !== BOT_OVERVIEW && !bot.includes(":") ? bot : null;
}
