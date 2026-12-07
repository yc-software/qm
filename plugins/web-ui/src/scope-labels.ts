import { api } from "./core-bridge.ts";
import { friendlyPrincipal } from "./app-view.ts";
import { appState } from "./shell-state.ts";

const labels = new Map<string, string>();
const displayNames = new Map<string, string>();
const requested = new Set<string>();

export async function loadScopeLabels(scopes: Iterable<string>): Promise<void> {
  const missing = [...new Set(scopes)].filter(
    (scope) =>
      (scope.startsWith("personal:") || scope.startsWith("channel:")) && !labels.has(scope) && !requested.has(scope),
  );
  if (!missing.length) return;
  const query = missing.map((scope) => `scope=${encodeURIComponent(scope)}`).join("&");
  const response = await api<{ labels: Record<string, string>; names?: Record<string, string> }>(
    `/api/scope-labels?${query}`,
  );
  rememberScopeLabels(response.labels, response.names);
  for (const scope of missing) requested.add(scope);
}

export function scopePerson(scope: string): string {
  const labeled = labels.get(scope);
  if (labeled) return labeled.slice("personal:".length);
  if (appState.me?.personalScope === scope) return appState.me.user;
  return scope.slice("personal:".length);
}

export function scopeDisplayName(scope: string): string | null {
  if (!scope.startsWith("personal:")) return null;
  const named = displayNames.get(scope);
  const mine = appState.me?.personalScope === scope ? appState.me.displayName?.trim() || null : null;
  if (named && (!mine || named.toLowerCase() !== appState.me?.user.toLowerCase())) return named;
  return mine ?? named ?? null;
}

export function scopePersonLabel(scope: string): string {
  return scopeDisplayName(scope) ?? friendlyPrincipal(scopePerson(scope));
}

export function scopeName(scope: string | null): string | null {
  return (scope?.startsWith("channel:") && labels.get(scope)) || null;
}

export function rememberScopeLabels(
  found: Record<string, string> | undefined,
  names?: Record<string, string> | undefined,
): void {
  for (const [scope, label] of Object.entries(found ?? {})) labels.set(scope, label);
  for (const [scope, name] of Object.entries(names ?? {})) {
    const trimmed = name.trim();
    if (trimmed) displayNames.set(scope, trimmed);
  }
}

export function rememberScopeEntries(entries: Iterable<{ scopeId?: string; label?: string }> | undefined): void {
  for (const entry of entries ?? []) {
    const label = entry.label?.trim();
    if (!entry.scopeId || !label) continue;
    if (entry.scopeId.startsWith("personal:")) displayNames.set(entry.scopeId, label);
    else if (entry.scopeId.startsWith("channel:")) labels.set(entry.scopeId, label);
  }
}
