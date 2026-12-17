import { CAPABILITY_TTL_MS, EGRESS_PROXY_AUD, mintCapabilityToken } from "../auth/capability-token.ts";
import { forceThroughProxyEnv } from "./sandbox-env.ts";

export interface TransferNetwork {
  egressProxyUrl?: string;
  capabilitySecret?: string;
  signingSecret?: string;
}

export async function transferProxyConfig(
  network: TransferNetwork | undefined,
  scope: string,
  url: string,
  ttl: number,
) {
  if (!network?.egressProxyUrl) return "";
  const secret = network.capabilitySecret ?? network.signingSecret;
  if (!secret) throw new Error("Home snapshot proxy requires a capability secret");
  const token = await mintCapabilityToken(
    {
      actorId: "system:home-snapshot",
      scopeId: scope,
      aud: EGRESS_PROXY_AUD,
      egress: { allowedHosts: [new URL(url).hostname], denyPrivateNetworks: true },
      exp: Date.now() + Math.min(ttl, CAPABILITY_TTL_MS),
    },
    secret,
  );
  return `proxy = ${JSON.stringify(forceThroughProxyEnv(network.egressProxyUrl, token, {}).HTTPS_PROXY)}\nnoproxy = ""\n`;
}
