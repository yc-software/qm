import { disclosedMemory } from "../../memory/disclosure.ts";
import type { MemoryService } from "../../memory/memory-service.ts";
import { parseScopeId, personalScope, type Principal } from "../../types.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { internalDeliveryAudience } from "../../auth/self-read-audience.ts";
import { tenantOf, type ApiCtx } from "./route.ts";
import { orgScope } from "./shared.ts";

export async function memoryForRequest(ctx: ApiCtx, sourcePrincipal?: string): Promise<MemoryService | undefined> {
  const id = ctx.capability?.actorId ?? ctx.actor?.p ?? sourcePrincipal;
  if (!id) return undefined;
  const actor: Principal = ctx.deps.identity.classify(id) ?? { id, type: "internal" };
  const targetScope = ctx.capability?.scopeId ?? personalScope(id);
  const claimed = ctx.capability
    ? [...(ctx.capability.memory?.read ?? []), ctx.capability.memory?.write, ctx.capability.memory?.orgWrite].filter(
        (scope): scope is string => !!scope,
      )
    : [personalScope(id)];
  const nativeScopes = claimed.filter(
    (scope) =>
      scope === targetScope ||
      scope === orgScope(ctx.deps) ||
      ["team", "persona"].includes(parseScopeId(scope).kind ?? ""),
  );
  const scopeReadAudience =
    ctx.capability && carriesPersonAuthority(ctx.capability) && internalDeliveryAudience(ctx.capability)
      ? ctx.capability.members
      : undefined;
  const teamIds = nativeScopes
    .map(parseScopeId)
    .filter(({ kind }) => kind === "team")
    .map(({ ref }) => ref);
  const actorTeams =
    scopeReadAudience?.length && teamIds.length
      ? await ctx.deps.teams?.memberTeams(tenantOf(ctx), actor.id, teamIds)
      : undefined;
  return disclosedMemory(ctx.deps.memory, {
    actor: actorTeams ? { ...actor, teamIds: [...new Set([...(actor.teamIds ?? []), ...actorTeams])] } : actor,
    targetScope,
    nativeScopes,
    audience: targetScope === personalScope(id) ? [actor] : (ctx.capability?.members ?? []),
    open: !ctx.capability || carriesPersonAuthority(ctx.capability),
    scopeReadAudience,
    membershipControlsScope: ctx.app.membershipControlsScope,
    ...(ctx.capability?.memory?.notebookOnly ? { notebookOnly: true } : {}),
    config: ctx.deps.config,
    isCurrentSharedScopeMember: (person, scope) => ctx.app.isCurrentSharedScopeMember(person, scope),
    currentScopeMembers: (scope) => ctx.app.currentScopeMembers(scope),
  });
}
