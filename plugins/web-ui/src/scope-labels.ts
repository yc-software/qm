import { api } from "./core-bridge.ts";

const labels = new Map<string, string>();
const displayNames = new Map<string, string>();
const requested = new Set<string>();

function isUuid(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < 36; i++) {
    const ch = value[i]!;
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (ch !== "-") return false;
    } else if (!((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F"))) {
      return false;
    }
  }
  return true;
}

export function friendlyPrincipal(principal: string | undefined): string {
  const local = (principal ?? "").split("@")[0]!.trim();
  if (!local) return "Unknown owner";
  if (local.includes(":") || isUuid(local)) return "Unknown person";
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toLocaleUpperCase() + part.slice(1))
    .join(" ");
}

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
  return (labels.get(scope) ?? scope).slice("personal:".length);
}

export function scopePersonLabel(scope: string): string {
  return displayNames.get(scope) ?? friendlyPrincipal(scopePerson(scope));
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
