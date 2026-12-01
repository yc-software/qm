import type { EgressPolicy, Principal, ScopeId } from "../types.ts";
import { entitledScopes } from "./context-filter.ts";
import type { ScopedConfigStore } from "./config-store.ts";
import { DENY_ALL_HOST, narrowEgressPolicies } from "./egress-policy.ts";

function principalEgress(
  p: Principal,
  config: ScopedConfigStore,
  orgScope: ScopeId,
  contextScope: ScopeId | undefined,
): EgressPolicy {
  const allowedHosts = new Set<string>();
  const deniedHosts = new Set<string>();
  let denyPrivateNetworks = false;
  for (const s of entitledScopes(false)(p, contextScope ?? orgScope, orgScope)) {
    const policy = config.getEgress(s);
    if (!policy) continue;
    for (const h of policy.allowedHosts ?? []) allowedHosts.add(h);
    for (const h of policy.deniedHosts ?? []) deniedHosts.add(h);
    if (policy.denyPrivateNetworks) denyPrivateNetworks = true;
  }
  return {
    allowedHosts: [...allowedHosts],
    deniedHosts: [...deniedHosts],
    ...(denyPrivateNetworks ? { denyPrivateNetworks: true } : {}),
  };
}

export function audienceEgressFloor(
  audience: Principal[],
  config: ScopedConfigStore,
  orgScope: ScopeId,
  contextScope?: ScopeId,
): EgressPolicy {
  if (audience.length === 0) return { allowedHosts: [DENY_ALL_HOST], deniedHosts: [] };
  const [first, ...rest] = audience.map((p) => principalEgress(p, config, orgScope, contextScope));
  return rest.reduce((acc, next) => narrowEgressPolicies(acc, next), first!);
}
