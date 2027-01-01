export function isSharedChatScope(scopeId: string): boolean {
  return scopeId.startsWith("group:web:");
}
