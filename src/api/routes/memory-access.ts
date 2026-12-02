import { disclosedMemory } from "../../memory/disclosure.ts";
import type { MemoryService } from "../../memory/memory-service.ts";
import { parseScopeId, personalScope, type Principal, type ScopeId } from "../../types.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import type { ApiCtx } from "./route.ts";
import { orgScope } from "./shared.ts";

export function memoryForRequest(
  ctx: ApiCtx,
  sourcePrincipal?: string,
  browsedScope?: ScopeId,
): MemoryService | undefined {
  const id = ctx.capability?.actorId ?? ctx.actor?.p ?? sourcePrincipal;
  if (!id) return undefined;
  const actor: Principal = ctx.deps.identity.classify(id) ?? { id, type: "internal" };
  const targetScope = ctx.capability?.scopeId ?? browsedScope ?? personalScope(id);
  const claimed = ctx.capability
    ? [...(ctx.capability.memory?.read ?? []), ctx.capability.memory?.write, ctx.capability.memory?.orgWrite].filter(
        (scope): scope is string => !!scope,
      )
    : [targetScope];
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
    audience: !ctx.capability || targetScope === personalScope(id) ? [actor] : (ctx.capability.members ?? []),
    open: !ctx.capability || carriesPersonAuthority(ctx.capability),
    ...(ctx.capability?.memory?.notebookOnly ? { notebookOnly: true } : {}),
    config: ctx.deps.config,
    isCurrentSharedScopeMember: (person, scope) => ctx.app.isCurrentSharedScopeMember(person, scope),
    currentScopeMembers: (scope) => ctx.app.currentScopeMembers(scope),
  });
}
