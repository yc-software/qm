import { withTimeout } from "../util/async.ts";
import { createSweeper } from "../util/sweeper.ts";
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

export async function withUploadProxy(
  opts: {
    network: TransferNetwork | undefined;
    scope: string;
    url: string;
    partMs: number;
    left: () => number;
    write: (file: string, data: Uint8Array) => Promise<void>;
    run: (script: string, ms: number) => Promise<string>;
  },
  upload: (proxied: boolean) => Promise<string>,
) {
  const { network, scope, url, left, write, run } = opts;
  if (!network?.egressProxyUrl) return upload(false);
  const ttl = Math.min(opts.partMs, CAPABILITY_TTL_MS);
  const grant = async (file: string) => {
    const config = await transferProxyConfig(network, scope, url, Math.min(left(), ttl));
    await write(file, Buffer.from(config));
  };
  const renewal = createSweeper(
    async () => {
      await withTimeout(() => grant("next"), Math.min(left(), ttl / 2), "snapshot proxy renewal");
      await run('mv -f "$d/next" "$d/config"', Math.min(left(), ttl / 2));
    },
    ttl / 2,
    { label: "snapshot proxy" },
  );
  await withTimeout(() => grant("config"), Math.min(left(), ttl), "snapshot proxy grant");
  if (left() > ttl / 2) renewal.start();
  try {
    return await upload(true);
  } finally {
    await renewal.stop();
  }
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
