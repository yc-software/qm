import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const SANDBOX_BACKEND_NAMES = [
  "sprites",
  "aws",
  "local",
  "smolmachines",
  "e2b",
  "modal",
  "porter",
  "agent37",
  "superserve",
  "do-managed-agents",
  "render",
] as const;

export const SANDBOX_PROVIDERS_DIR = "sandbox-providers";
const SANDBOX_PROVIDER_BUILD_TARGETS: readonly string[] = ["docker", "aws"];

const ID_MAX = 63;
const ID_CHARS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const NPM_ENTRIES = ["package.json", "node_modules"];

function sandboxProviderIdError(id: string): string | null {
  if (id.length > ID_MAX || !ID_CHARS.test(id))
    return `a provider id is 1 to ${ID_MAX} lowercase letters, digits or hyphens, not starting or ending with a hyphen`;
  if (SANDBOX_BACKEND_NAMES.some((name) => name === id)) return `${id} is already a built-in sandbox backend`;
  return null;
}

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

export function sandboxProviderLayout(dir: string): { ids: string[]; errors: string[] } {
  const ids: string[] = [];
  const errors: string[] = [];
  if (!existsSync(dir)) return { ids, errors };
  if (!statSync(dir).isDirectory()) return { ids, errors: [`${SANDBOX_PROVIDERS_DIR} must be a directory`] };
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const path = `${SANDBOX_PROVIDERS_DIR}/${entry.name}`;
    if (!entry.isDirectory()) {
      errors.push(`${path} is not a provider directory; ${SANDBOX_PROVIDERS_DIR}/ only holds <id>/index.ts`);
      continue;
    }
    const idError = sandboxProviderIdError(entry.name);
    if (idError) {
      errors.push(`${path}/: ${idError}`);
      continue;
    }
    if (!isFile(join(dir, entry.name, "index.ts"))) {
      errors.push(`${path}/ has no index.ts`);
      continue;
    }
    const installed = NPM_ENTRIES.filter((name) => existsSync(join(dir, entry.name, name)));
    if (installed.length) {
      errors.push(
        `${path}/ holds ${installed.join(" and ")}; a provider imports Node built-ins and qm/sandbox-provider only, and nothing is installed for it`,
      );
      continue;
    }
    ids.push(entry.name);
  }
  return { ids, errors };
}

export function sandboxProviderBuildContext(configDir: string, service: string): string[] {
  const dir = join(configDir, SANDBOX_PROVIDERS_DIR);
  return service === "core" && existsSync(dir) ? ["--build-context", `${SANDBOX_PROVIDERS_DIR}=${dir}`] : [];
}

export function sandboxProvidersLeftOut(
  ids: readonly string[],
  target: string,
  up: { buildFrom?: boolean; candidate?: string; only?: readonly string[]; coreImage?: string },
): string | null {
  if (!ids.length || up.candidate || (up.only && !up.only.includes("core"))) return null;
  const builds = SANDBOX_PROVIDER_BUILD_TARGETS.includes(target);
  if (up.buildFrom ? builds : up.coreImage) return null;
  const own = `build your own core image with the directory at /app/${SANDBOX_PROVIDERS_DIR} and name it in imageOverrides.core`;
  return `${SANDBOX_PROVIDERS_DIR}/ holds ${ids.join(", ")}, and this deployment's core image would not carry it: ${
    builds
      ? `build core from source with --build-from, or ${own}`
      : `target ${target} cannot build it into core, so ${own}`
  }`;
}
