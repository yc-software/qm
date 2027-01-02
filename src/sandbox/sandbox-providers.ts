import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_PROVIDERS_DIR, sandboxProviderLayout } from "../../cli/src/sandbox-providers.ts";
import type { CredentialPathSpec } from "../credentials/resident-paths.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import { attestableActor, attestedActorHeaders, attestedPerson, canonicalPerson } from "../directory/person.ts";
import { isSystemActor } from "../types.ts";
import { currentModelRequestContext } from "../model/request-context.ts";
import { errMessage } from "../util/errors.ts";
import type { BlobStagingOptions } from "./exec-file-ops.ts";
import type { Sandbox } from "./sandbox.ts";

export interface SandboxProviderContext {
  env: NodeJS.ProcessEnv;
  defaultTimeoutSec: number;
  credentialPaths: CredentialPathSpec[];
  advertisedTools: readonly string[];
  installFiles(): readonly LayerInstallFile[];
  blobStaging: BlobStagingOptions;
  creatorOf(backingScopeId: string): Promise<string | undefined>;
  createdBy(backingScopeId: string): Promise<string | undefined>;
  creatorHeaders(backingScopeId: string): Promise<Record<string, string>>;
  createdByHeaders(backingScopeId: string): Promise<Record<string, string>>;
  requesterHeaders(): Record<string, string>;
  onError(e: { category: string; code: string; message: string; scopeLabel?: string }, error?: unknown): void;
}

export interface SandboxProvider {
  id: string;
  build(ctx: SandboxProviderContext): Sandbox | undefined;
}

const CORE_PROVIDERS_DIR = fileURLToPath(new URL(`../../${SANDBOX_PROVIDERS_DIR}`, import.meta.url));

export function loadSandboxProviders(dir: string = CORE_PROVIDERS_DIR): SandboxProvider[] {
  const { ids, errors } = sandboxProviderLayout(dir);
  if (errors.length) throw new Error(`sandbox providers in ${dir} cannot load:\n- ${errors.join("\n- ")}`);
  const load = createRequire(import.meta.url);
  return ids.map((id) => {
    const file = join(dir, id, "index.ts");
    let loaded: { default?: Partial<SandboxProvider> };
    try {
      loaded = load(file) as { default?: Partial<SandboxProvider> };
    } catch (cause) {
      throw new Error(`sandbox provider ${file} failed to load: ${errMessage(cause)}`, { cause });
    }
    const provider = loaded.default;
    if (provider?.id !== id || typeof provider.build !== "function")
      throw new Error(`sandbox provider ${file} must default-export { id: ${JSON.stringify(id)}, build(ctx) }`);
    return provider as SandboxProvider;
  });
}

function turnRequesterHeaders(): Record<string, string> {
  const { actorId } = currentModelRequestContext();
  const requester = actorId && !isSystemActor(actorId) ? attestableActor(canonicalPerson(actorId)) : undefined;
  if (!requester) return {};
  const { "x-qm-actor": actor, "x-qm-actor-aliases": aliases } = attestedActorHeaders(requester);
  return { "x-qm-requester": actor!, "x-qm-requester-aliases": aliases! };
}

export function buildSandboxProviders(
  ctx: Omit<SandboxProviderContext, "creatorHeaders" | "createdByHeaders" | "requesterHeaders">,
  providers: SandboxProvider[] = loadSandboxProviders(),
): Record<string, Sandbox> {
  const built: Record<string, Sandbox> = {};
  for (const provider of providers) {
    const { id } = provider;
    const sandbox = provider.build({
      ...ctx,
      async creatorHeaders(backingScopeId) {
        const creator = await ctx.creatorOf(backingScopeId);
        if (!creator)
          throw new Error(`sandbox provider ${id}: ${backingScopeId} is not a computer that acts as its creator`);
        return attestedActorHeaders(attestedPerson(creator, `sandbox provider ${id}`));
      },
      async createdByHeaders(backingScopeId) {
        const creator = await ctx.createdBy(backingScopeId);
        if (!creator) throw new Error(`sandbox provider ${id}: ${backingScopeId} is not a known computer`);
        return attestedActorHeaders(attestedPerson(creator, `sandbox provider ${id}`));
      },
      requesterHeaders: turnRequesterHeaders,
    });
    if (!sandbox) continue;
    if (sandbox.profile.backend !== id)
      throw new Error(
        `sandbox provider ${id} built a computer whose profile names backend ${JSON.stringify(sandbox.profile.backend)}; it must be ${JSON.stringify(id)}`,
      );
    built[id] = sandbox;
  }
  return built;
}
