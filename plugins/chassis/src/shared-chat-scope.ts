export const SHARED_CHAT_SCOPE_PREFIX = "group:web:";

export function isSharedChatScope(scopeId: string): boolean {
  return scopeId.startsWith(SHARED_CHAT_SCOPE_PREFIX);
}
