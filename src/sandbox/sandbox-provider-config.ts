import { posix } from "node:path";
import { z } from "zod";
import { CREDENTIAL_PATH_RE } from "../../cli/src/credential-paths.ts";
import { isDnsLabel } from "../../plugins/chassis/src/dns-label.ts";
import { providerServiceUrl } from "../memory/provider-config.ts";
import { parsePrivateNetworkOrigins } from "../util/network.ts";
import { SANDBOX_BACKEND_NAMES } from "./sandbox.ts";

export interface SandboxProviderConfig {
  id: string;
  url: string;
  token: string;
  homeDir: string;
  actsAsCreator: boolean;
  maxExecSec?: number;
}

const schema = z.strictObject({
  providers: z.array(
    z.strictObject({
      id: z.string(),
      url: z.string(),
      tokenEnv: z.string(),
      homeDir: z.string(),
      actsAsCreator: z.boolean().optional(),
      maxExecSec: z.int().positive().optional(),
    }),
  ),
});

export function parseSandboxProviderConfig(value: string | undefined, env: NodeJS.ProcessEnv): SandboxProviderConfig[] {
  if (!value?.trim()) return [];
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    throw new Error("SANDBOX_PROVIDER_CONFIG must be valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error(`SANDBOX_PROVIDER_CONFIG is invalid:\n${z.prettifyError(parsed.error)}`);
  const allowedOrigins = parsePrivateNetworkOrigins(env.PRIVATE_NETWORK_ALLOWED_ORIGINS);
  const taken = new Set<string>(SANDBOX_BACKEND_NAMES);
  return parsed.data.providers.map(({ id, tokenEnv, homeDir, actsAsCreator, maxExecSec, ...raw }) => {
    if (!isDnsLabel(id))
      throw new Error(
        `sandbox provider id ${JSON.stringify(id)} must be 1 to 63 lowercase letters, digits or hyphens, not starting or ending with a hyphen`,
      );
    if (taken.has(id)) throw new Error(`sandbox provider id ${id} is already a sandbox backend name`);
    taken.add(id);
    const token = env[tokenEnv];
    if (!token) throw new Error(`sandbox provider ${id} requires ${tokenEnv}`);
    if (posix.resolve(homeDir) !== homeDir || homeDir === "/" || !CREDENTIAL_PATH_RE.test(homeDir))
      throw new Error(
        `sandbox provider ${id}.homeDir must be an absolute directory path of letters, digits and ._/@+- with no trailing slash`,
      );
    const url = providerServiceUrl(raw.url, `sandbox provider ${id}.url`, allowedOrigins);
    if (new URL(url).search) throw new Error(`sandbox provider ${id}.url must not carry a query string`);
    return { id, url, token, homeDir, actsAsCreator: actsAsCreator === true, ...(maxExecSec ? { maxExecSec } : {}) };
  });
}
