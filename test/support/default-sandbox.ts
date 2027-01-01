import type { Core } from "../../src/wiring.ts";
import type { ScopeId } from "../../src/types.ts";

export async function selectDefaultSandbox(built: Core, actorId: string, ...scopes: ScopeId[]): Promise<void> {
  for (const scopeId of scopes) {
    const resources = built.sandboxResources.forTurn({ actorId, scopeId, isCurrent: async () => true });
    const record = await resources.create(actorId, scopeId, await resources.defaultBackend());
    await resources.setDefault(actorId, scopeId, record.id);
  }
}

export function creatorComputer({ sandbox, sandboxResources }: Core, owner: string, scopeId: ScopeId) {
  const member = { actsAsMember: true, internalAudience: true, webhook: false };
  const asked = [undefined, undefined, undefined, undefined, true, member] as const;
  sandbox.profile.actsAsCreator = true;
  return sandboxResources
    .create(owner, scopeId, "sprites", "box", ...asked)
    .finally(() => delete sandbox.profile.actsAsCreator);
}
