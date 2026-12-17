import { CAPABILITY_TTL_MS, EGRESS_PROXY_AUD, mintCapabilityToken } from "../auth/capability-token.ts";
import { scopeActor, type EgressPolicy } from "../types.ts";
import { egressDecision, intersectEgressPolicies } from "../resolution/egress-policy.ts";
import { forceThroughProxyEnv } from "./sandbox-env.ts";

export interface TransferNetwork {
  egressProxyUrl?: string;
  capabilitySecret?: string;
  signingSecret?: string;
  snapshotEgress?: (scope: string) => Promise<{ owner: string; policy: EgressPolicy }>;
}

export async function transferProxyConfig(
  network: TransferNetwork | undefined,
  scope: string,
  url: string,
  ttl: number,
) {
  if (!network?.egressProxyUrl) return "";
  const secret = network.capabilitySecret ?? network.signingSecret;
  if (!secret || !network.snapshotEgress)
    throw new Error("Home snapshot proxy requires a capability secret and scope policy");
  const { owner, policy } = await network.snapshotEgress(scope);
  const host = new URL(url).hostname;
  if (!egressDecision(host, policy).allow) throw new Error("Scope egress policy denies home snapshot storage");
  const egress = intersectEgressPolicies({ allowedHosts: [host], denyPrivateNetworks: true }, policy);
  const token = await mintCapabilityToken(
    {
      actorId: scopeActor(owner),
      scopeId: owner,
      aud: EGRESS_PROXY_AUD,
      egress,
      exp: Date.now() + Math.min(ttl, CAPABILITY_TTL_MS),
    },
    secret,
  );
  return `proxy = ${JSON.stringify(forceThroughProxyEnv(network.egressProxyUrl, token, {}).HTTPS_PROXY)}\nnoproxy = ""\n`;
}
