import type { EgressPolicy, Principal, ScopeId } from "../types.ts";
import { entitledScopes } from "./context-filter.ts";
import type { ScopedConfigStore } from "./config-store.ts";
import { narrowEgressPolicies } from "./egress-policy.ts";

function combineScopeEgress(scopes: readonly ScopeId[], config: ScopedConfigStore): EgressPolicy {
  const allowedHosts = new Set<string>();
  const deniedHosts = new Set<string>();
  let denyAll = false;
  let denyPrivateNetworks = false;
  for (const s of scopes) {
    const policy = config.getEgress(s);
    if (!policy) continue;
    if (policy.denyAll) denyAll = true;
    for (const h of policy.allowedHosts ?? []) allowedHosts.add(h);
    for (const h of policy.deniedHosts ?? []) deniedHosts.add(h);
    if (policy.denyPrivateNetworks) denyPrivateNetworks = true;
  }
  return {
    allowedHosts: denyAll ? [] : [...allowedHosts],
    deniedHosts: [...deniedHosts],
    ...(denyAll ? { denyAll: true } : {}),
    ...(denyPrivateNetworks ? { denyPrivateNetworks: true } : {}),
  };
}

export function audienceEgressFloor(
  audience: Principal[],
  config: ScopedConfigStore,
  orgScope: ScopeId,
  contextScope?: ScopeId,
): EgressPolicy {
  if (audience.length === 0) {
    const scopes = contextScope && contextScope !== orgScope ? [orgScope, contextScope] : [orgScope];
    return { ...combineScopeEgress(scopes, config), allowedHosts: [], denyAll: true };
  }
  const seen = new Set<string>();
  let acc: EgressPolicy | null = null;
  for (const p of audience) {
    const active = entitledScopes(false)(p, contextScope ?? orgScope, orgScope).filter(
      (s) => config.getEgress(s) !== null,
    );
    const key = JSON.stringify([...new Set(active)].sort());
    if (seen.has(key)) continue;
    seen.add(key);
    const next = combineScopeEgress(active, config);
    acc = acc ? narrowEgressPolicies(acc, next) : next;
  }
  return acc ?? { allowedHosts: [], deniedHosts: [] };
}
