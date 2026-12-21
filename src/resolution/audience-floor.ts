import type { EgressPolicy, Principal, ScopeId } from "../types.ts";
import { entitledScopes } from "./context-filter.ts";
import type { ScopedConfigStore } from "./config-store.ts";
import { narrowEgressPolicies } from "./egress-policy.ts";

function combineAllowScopes(
  scopes: readonly ScopeId[],
  policies: ReadonlyMap<ScopeId, EgressPolicy | null>,
): EgressPolicy {
  const allowedHosts = new Set<string>();
  let denyAll = false;
  for (const s of scopes) {
    const policy = policies.get(s);
    if (!policy) continue;
    if (policy.denyAll) denyAll = true;
    for (const h of policy.allowedHosts ?? []) allowedHosts.add(h);
  }
  return {
    allowedHosts: denyAll ? [] : [...allowedHosts],
    deniedHosts: [],
    ...(denyAll ? { denyAll: true } : {}),
  };
}

export function audienceEgressFloor(
  audience: Principal[],
  config: ScopedConfigStore,
  orgScope: ScopeId,
  contextScope?: ScopeId,
): EgressPolicy {
  const policies = new Map<ScopeId, EgressPolicy | null>();
  const getPolicy = (s: ScopeId): EgressPolicy | null => {
    if (!policies.has(s)) policies.set(s, config.getEgress(s));
    return policies.get(s) ?? null;
  };
  const deniedHosts = new Set<string>();
  let denyPrivateNetworks = false;
  const seenDeniedScopes = new Set<ScopeId>();
  const recordDenied = (s: ScopeId, policy: EgressPolicy): void => {
    if (seenDeniedScopes.has(s)) return;
    seenDeniedScopes.add(s);
    for (const h of policy.deniedHosts ?? []) deniedHosts.add(h);
    if (policy.denyPrivateNetworks) denyPrivateNetworks = true;
  };
  if (audience.length === 0) {
    const scopes = contextScope && contextScope !== orgScope ? [orgScope, contextScope] : [orgScope];
    for (const s of scopes) {
      const policy = getPolicy(s);
      if (policy) recordDenied(s, policy);
    }
    return {
      allowedHosts: [],
      deniedHosts: [...deniedHosts],
      denyAll: true,
      ...(denyPrivateNetworks ? { denyPrivateNetworks: true } : {}),
    };
  }
  const seenSingleAllow = new Set<ScopeId>();
  const seenMultiAllow = new Set<string>();
  const normalized = new Map<string, string>();
  let allowPolicy: EgressPolicy | null = null;
  for (const p of audience) {
    const allowScopes: ScopeId[] = [];
    for (const s of entitledScopes(false)(p, contextScope ?? orgScope, orgScope)) {
      const policy = getPolicy(s);
      if (!policy) continue;
      recordDenied(s, policy);
      if (!allowPolicy?.denyAll && (policy.denyAll || (policy.allowedHosts?.length ?? 0) > 0)) {
        if (!allowScopes.includes(s)) allowScopes.push(s);
      }
    }
    if (allowPolicy?.denyAll || allowScopes.length === 0) continue;
    if (allowScopes.length === 1) {
      const only = allowScopes[0]!;
      if (seenSingleAllow.has(only)) continue;
      seenSingleAllow.add(only);
    } else {
      const key = JSON.stringify(allowScopes.sort());
      if (seenMultiAllow.has(key)) continue;
      seenMultiAllow.add(key);
    }
    const next = combineAllowScopes(allowScopes, policies);
    allowPolicy = allowPolicy ? narrowEgressPolicies(allowPolicy, next, normalized) : next;
  }
  return {
    allowedHosts: allowPolicy?.denyAll ? [] : (allowPolicy?.allowedHosts ?? []),
    deniedHosts: [...deniedHosts],
    ...(allowPolicy?.denyAll ? { denyAll: true } : {}),
    ...(denyPrivateNetworks ? { denyPrivateNetworks: true } : {}),
  };
}
