import { existsSync, lstatSync, readdirSync } from "node:fs";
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

const ID_CHARS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const NPM_ENTRIES = ["package.json", "node_modules"];

function sandboxProviderIdError(id: string): string | null {
  if (!ID_CHARS.test(id))
    return "a provider id is lowercase letters, digits or hyphens, not starting or ending with a hyphen";
  if (SANDBOX_BACKEND_NAMES.some((name) => name === id)) return `${id} is already a built-in sandbox backend`;
  return null;
}

function unshippable(dir: string, path: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = `${path}/${entry.name}`;
    if (entry.name.startsWith("."))
      return [`${at} is hidden; everything in ${SANDBOX_PROVIDERS_DIR}/ ships in the core image`];
    if (entry.isSymbolicLink()) return [`${at} is a symlink; the core image would not carry what it points at`];
    if (NPM_ENTRIES.includes(entry.name))
      return [`${at}: a provider imports Node built-ins and qm/sandbox-provider only, and nothing is installed for it`];
    return entry.isDirectory() ? unshippable(join(dir, entry.name), at) : [];
  });
}

export function sandboxProviderLayout(dir: string): { ids: string[]; errors: string[] } {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return { ids: [], errors: [] };
  if (!stat.isDirectory()) return { ids: [], errors: [`${SANDBOX_PROVIDERS_DIR} must be a directory`] };
  const errors = unshippable(dir, SANDBOX_PROVIDERS_DIR);
  const ids: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && !entry.isSymbolicLink() && !NPM_ENTRIES.includes(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const path = `${SANDBOX_PROVIDERS_DIR}/${entry.name}`;
    const idError = entry.isDirectory() ? sandboxProviderIdError(entry.name) : null;
    if (!entry.isDirectory())
      errors.push(`${path} is not a provider directory; ${SANDBOX_PROVIDERS_DIR}/ only holds <id>/index.ts`);
    else if (idError) errors.push(`${path}/: ${idError}`);
    else if (!lstatSync(join(dir, entry.name, "index.ts"), { throwIfNoEntry: false })?.isFile())
      errors.push(`${path}/ has no index.ts`);
    else ids.push(entry.name);
  }
  return { ids: errors.length ? [] : ids, errors };
}

export function sandboxProviderBuildContext(configDir: string, service: string): string[] {
  const dir = join(configDir, SANDBOX_PROVIDERS_DIR);
  return service === "core" && existsSync(dir) ? ["--build-context", `${SANDBOX_PROVIDERS_DIR}=${dir}`] : [];
}

export function sandboxProvidersLeftOut(
  ids: readonly string[],
  target: string,
  up: { buildFrom?: boolean; candidate?: string; only?: readonly string[] },
): string | null {
  if (!ids.length || up.candidate || (up.only && !up.only.includes("core"))) return null;
  const builds = SANDBOX_PROVIDER_BUILD_TARGETS.includes(target);
  if (builds && up.buildFrom) return null;
  return `${SANDBOX_PROVIDERS_DIR}/ holds ${ids.join(", ")}, and this deployment's core image would not carry it: ${
    builds ? "build core from source with --build-from" : `target ${target} cannot build it into core`
  }`;
}
