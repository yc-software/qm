import type { SANDBOX_BACKEND_NAMES } from "./sandbox-providers.ts";

export const HOSTING_PROVIDER_IDS = ["docker", "fly", "aws", "render"] as const;

export type Target = (typeof HOSTING_PROVIDER_IDS)[number];

export const isTarget = (value: unknown): value is Target =>
  typeof value === "string" && (HOSTING_PROVIDER_IDS as readonly string[]).includes(value);

export const DEPLOYABLE_SANDBOX_BACKENDS = {
  local: "Docker containers on the deployment host",
  sprites: "Fly Sprites",
  aws: "Lambda MicroVM sandboxes",
  agent37: "",
  superserve: "Superserve sandboxes",
  e2b: "E2B sandboxes",
  render: "Render Sandboxes",
} as const satisfies Partial<Record<(typeof SANDBOX_BACKEND_NAMES)[number], string>>;

export type DeployableSandboxBackend = keyof typeof DEPLOYABLE_SANDBOX_BACKENDS;

export const isDeployableSandboxBackend = (value: unknown): value is DeployableSandboxBackend =>
  typeof value === "string" && Object.hasOwn(DEPLOYABLE_SANDBOX_BACKENDS, value);

export interface SandboxBackendPolicy {
  allowed: readonly DeployableSandboxBackend[];
  requireExplicit: boolean;
}

export const SANDBOX_BACKEND_POLICY: Record<Target, SandboxBackendPolicy> = {
  docker: { allowed: ["local", "sprites", "agent37", "superserve", "e2b"], requireExplicit: false },
  fly: { allowed: ["sprites", "agent37", "superserve", "e2b"], requireExplicit: false },
  aws: { allowed: ["sprites", "aws", "agent37", "superserve", "e2b"], requireExplicit: true },
  render: { allowed: ["render"], requireExplicit: false },
};

export const targetsAllowingSandboxBackend = (backend: DeployableSandboxBackend): Target[] =>
  HOSTING_PROVIDER_IDS.filter((target) => SANDBOX_BACKEND_POLICY[target].allowed.includes(backend));

export const sandboxBackendChoices = (): string => {
  const choices = Object.entries(DEPLOYABLE_SANDBOX_BACKENDS).map(([id, label]) =>
    label ? `"${id}" (${label})` : `"${id}"`,
  );
  return `${choices.slice(0, -1).join(", ")}, or ${choices.at(-1)}`;
};

export const hostingProviderChoices = (): string =>
  `${HOSTING_PROVIDER_IDS.slice(0, -1).join(", ")}, or ${HOSTING_PROVIDER_IDS.at(-1)}`;
