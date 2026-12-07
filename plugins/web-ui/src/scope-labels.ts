import { isUuid } from "../../chassis/src/uuid.ts";
import { reportHandledError } from "./browser-errors.ts";
import { api } from "./core-bridge.ts";

const labels = new Map<string, string>();
const displayNames = new Map<string, string>();
const requested = new Set<string>();
const pending = new Map<string, Promise<boolean>>();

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

export async function loadScopeLabels(scopes: Iterable<string>): Promise<boolean> {
  const unique = [...new Set(scopes)].filter((scope) => scope.startsWith("personal:") || scope.startsWith("channel:"));
  const waits = new Set<Promise<boolean>>();
  const missing: string[] = [];
  for (const scope of unique) {
    const inflight = pending.get(scope);
    if (inflight) waits.add(inflight);
    else if (!labels.has(scope) && !displayNames.has(scope) && !requested.has(scope)) missing.push(scope);
  }
  if (missing.length) {
    const query = missing.map((scope) => `scope=${encodeURIComponent(scope)}`).join("&");
    const request = api<{ labels: Record<string, string>; names?: Record<string, string> }>(
      `/api/scope-labels?${query}`,
    )
      .then((response) => {
        rememberScopeLabels(response.labels, response.names);
        for (const scope of missing) requested.add(scope);
        return true;
      })
      .catch((error: unknown) => {
        reportHandledError("web:scope_labels", error);
        return false;
      })
      .finally(() => {
        for (const scope of missing) pending.delete(scope);
      });
    for (const scope of missing) pending.set(scope, request);
    waits.add(request);
  }
  if (!waits.size) return false;
  return (await Promise.all(waits)).some(Boolean);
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
    if (!trimmed) continue;
    displayNames.set(scope, trimmed);
    const alias = labels.get(scope);
    if (alias?.startsWith("personal:")) displayNames.set(alias, trimmed);
  }
}
