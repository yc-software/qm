import type { SandboxPlan } from "@renderinc/sdk";
import { isIP } from "node:net";

export const RENDER_SANDBOX_TTL_SEC = 86400;
export const RENDER_IDLE_STOP_MS = 3600_000;

const RENDER_SANDBOX_PLANS = [
  { plan: "1c-2g", cpus: 1, memoryGb: 2 },
  { plan: "2c-4g", cpus: 2, memoryGb: 4 },
  { plan: "4c-8g", cpus: 4, memoryGb: 8 },
  { plan: "8c-16g", cpus: 8, memoryGb: 16 },
] as const satisfies ReadonlyArray<{ plan: SandboxPlan; cpus: number; memoryGb: number }>;

export const DEFAULT_RENDER_SANDBOX_PLAN = RENDER_SANDBOX_PLANS[1];

export function renderSandboxPlan(memoryGb?: number): SandboxPlan {
  if (memoryGb === undefined) return DEFAULT_RENDER_SANDBOX_PLAN.plan;
  if (!Number.isFinite(memoryGb) || memoryGb <= 0)
    throw new Error(`Render sandbox memory must be a positive number of GiB, got ${memoryGb}`);
  const match = RENDER_SANDBOX_PLANS.find((tier) => tier.memoryGb >= memoryGb);
  if (!match) {
    const largest = RENDER_SANDBOX_PLANS[RENDER_SANDBOX_PLANS.length - 1]!;
    throw new Error(
      `Render sandboxes offer up to ${largest.memoryGb} GiB (${RENDER_SANDBOX_PLANS.map((tier) => tier.plan).join(", ")}); requested ${memoryGb} GiB`,
    );
  }
  return match.plan;
}

export const RENDER_BASE_TOOLS: ReadonlyArray<readonly [label: string, command: string]> = [
  ["git", "git"],
  ["curl", "curl"],
  ["wget", "wget"],
  ["jq", "jq"],
  ["unzip", "unzip"],
  ["gnupg", "gpg"],
  ["python3", "python3"],
  ["gh", "gh"],
  ["aws (CLI v2)", "aws"],
  ["gcloud", "gcloud"],
  ["kubectl", "kubectl"],
  ["flyctl", "flyctl"],
  ["glab", "glab"],
];

export interface RenderBaseImage {
  ref: string;
  source: string;
  digest: string;
  name: string;
}

export function parseRenderSandboxImage(ref: string): RenderBaseImage {
  const at = ref.lastIndexOf("@");
  const source = at < 0 ? ref : ref.slice(0, at);
  const digest = at < 0 ? "" : ref.slice(at + 1);
  const colon = source.lastIndexOf(":");
  const repository = colon > source.lastIndexOf("/") ? source.slice(0, colon) : "";
  const tag = repository ? source.slice(colon + 1) : "";
  if (!tag || !/^sha256:[0-9a-f]{64}$/.test(digest))
    throw new Error(`Render sandbox image must be <repository>:<tag>@sha256:<digest>, got ${ref}`);
  return { ref, source, digest, name: `qm-${repository.slice(repository.lastIndexOf("/") + 1)}-${tag.slice(0, 7)}` };
}

export function renderEgressAllowlist(egressProxyUrl: string): string[] {
  const url = new URL(egressProxyUrl);
  if (
    url.protocol !== "https:" ||
    (url.port !== "" && url.port !== "443") ||
    isIP(url.hostname.replace(/^\[|\]$/g, ""))
  )
    throw new Error(
      "EGRESS_PROXY_URL must be an https URL with a host name on port 443: Render network policies admit only HTTPS to named hosts",
    );
  return [url.hostname.toLowerCase()];
}
