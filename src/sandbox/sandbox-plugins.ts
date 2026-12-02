import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import type { CredentialPathSpec } from "../credentials/resident-paths.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import type { Sandbox } from "./sandbox.ts";

interface SandboxPluginContext {
  env: NodeJS.ProcessEnv;
  creatorOf(backingScopeId: string): Promise<string | undefined>;
  credentialPaths: CredentialPathSpec[];
  extraTools: readonly string[];
  layerToolFiles(): readonly LayerInstallFile[];
  onError(e: { category: string; code: string; message: string; scopeLabel?: string }): void;
}

export interface SandboxPlugin {
  backend: string;
  build(ctx: SandboxPluginContext): Sandbox | undefined;
}

const PLUGIN_BACKEND = /^[a-z][a-z0-9-]{1,30}$/;

export function loadSandboxPlugins(specifiers: string | undefined, reserved: readonly string[]): SandboxPlugin[] {
  const list = (specifiers ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return [];
  const load = createRequire(import.meta.url);
  const seen = new Set<string>(reserved);
  return list.map((specifier) => {
    const target = isAbsolute(specifier) || specifier.startsWith(".") ? resolve(specifier) : specifier;
    const mod = load(target) as { default?: SandboxPlugin };
    const plugin = mod.default;
    if (!plugin || typeof plugin.build !== "function" || typeof plugin.backend !== "string")
      throw new Error(`sandbox plugin ${specifier} must default-export { backend, build }`);
    if (!PLUGIN_BACKEND.test(plugin.backend) || seen.has(plugin.backend))
      throw new Error(
        `sandbox plugin ${specifier}: backend name ${JSON.stringify(plugin.backend)} is invalid or taken`,
      );
    seen.add(plugin.backend);
    return plugin;
  });
}
