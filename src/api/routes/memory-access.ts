import { capabilityRoomScope, hydrateCapabilityMembers, isRoomScopedCapability } from "../../auth/capability-token.ts";
import { disclosedMemory } from "../../memory/disclosure.ts";
import type { MemoryService } from "../../memory/memory-service.ts";
import { parseScopeId, personalScope, type Principal } from "../../types.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import type { ApiCtx } from "./route.ts";
import { orgScope } from "./shared.ts";

export async function memoryForRequest(
  ctx: ApiCtx,
  operation: "read" | "write",
  sourcePrincipal?: string,
): Promise<MemoryService | undefined> {
  const capability = ctx.capability ? await hydrateCapabilityMembers(ctx.capability, ctx.deps.runs) : undefined;
  const id = capability?.actorId ?? ctx.actor?.p ?? sourcePrincipal;
  if (!id) return undefined;
  const actor: Principal = ctx.deps.identity.classify(id) ?? { id, type: "internal" };
  const targetScope =
    (capability ? capabilityRoomScope(capability) : undefined) ?? capability?.scopeId ?? personalScope(id);
  const claimed = capability
    ? [...(capability.memory?.read ?? []), capability.memory?.write, capability.memory?.orgWrite].filter(
        (scope): scope is string => !!scope,
      )
    : [personalScope(id)];
  const nativeScopes = claimed.filter(
    (scope) =>
      scope === targetScope ||
      scope === orgScope(ctx.deps) ||
      ["team", "persona"].includes(parseScopeId(scope).kind ?? ""),
  );
  return disclosedMemory(ctx.deps.memory, {
    actor,
    targetScope,
    nativeScopes,
    audience:
      targetScope === personalScope(id) && (!capability || !isRoomScopedCapability(capability))
        ? [actor]
        : (capability?.members ?? []),
    open: !capability || (operation === "write" && carriesPersonAuthority(capability)),
    ...(capability?.memory?.notebookOnly ? { notebookOnly: true } : {}),
    config: ctx.deps.config,
    isCurrentSharedScopeMember: (person, scope) => ctx.app.isCurrentSharedScopeMember(person, scope),
    currentScopeMembers: (scope) => ctx.app.currentScopeMembers(scope),
  });
}
