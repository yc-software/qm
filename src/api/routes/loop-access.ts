import { canAdministerLoop, mayStartLoop } from "../loop-administration.ts";
import { boundLoopCron } from "../../loops/authority.ts";
import { actionApproved } from "../action-approval.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { ownPrivateConversation } from "../../directory/person.ts";
import { asOrgAdmin, type CapabilityClaims } from "../../auth/capability-token.ts";
import { refuseImpersonated, refuseWithoutPerson, sendJson } from "../http.ts";
import { requirePersonAuthority } from "./shared.ts";
import type { ApiCtx } from "./route.ts";
import type { LoopServiceDeps } from "./loops.ts";
import type { Loop } from "../../loops/types.ts";
import { isSystemActor, parseScopeId, type ScopeId } from "../../types.ts";
import { errMessage } from "../../util/errors.ts";

interface ActingPrincipal {
  actorId: string;
  scopeId?: ScopeId;
  capability?: CapabilityClaims;
}

export function actingPrincipal(ctx: ApiCtx): ActingPrincipal | null {
  if (ctx.capability)
    return { actorId: ctx.capability.actorId, scopeId: ctx.capability.scopeId as ScopeId, capability: ctx.capability };
  if (ctx.actor?.p) return { actorId: ctx.actor.p };
  const principalId = (ctx.url.searchParams.get("principalId") ?? "").trim();
  if (principalId) return { actorId: principalId };
  sendJson(ctx.res, 403, { error: "forbidden", message: "loops need an agent capability or a principalId" });
  return null;
}

export async function requireSignOff(ctx: ApiCtx, summary: string, personMay = false, key?: string): Promise<boolean> {
  if (ctx.actor?.imp) {
    refuseImpersonated(ctx.res);
    return false;
  }
  if (ctx.capability) {
    if (personMay && carriesPersonAuthority(ctx.capability)) return true;
    if (!isSystemActor(ctx.capability.actorId)) return actionApproved(ctx, { summary, key });
    refuseWithoutPerson(ctx.res);
    return false;
  }
  if (ctx.actor?.p) return true;
  sendJson(ctx.res, 403, {
    error: "approval_unavailable",
    message: "This step needs a signed-in person or an agent run.",
  });
  return false;
}

export async function loadAdministrable(
  ctx: ApiCtx,
): Promise<{ deps: LoopServiceDeps; loop: Loop; acting: ActingPrincipal; owns: () => Promise<boolean> } | null> {
  const deps = ctx.deps.loops;
  const acting = actingPrincipal(ctx);
  if (!acting) return null;
  const loop = await deps.store.get(ctx.params.id ?? "");
  if (!loop) {
    sendJson(ctx.res, 404, { error: "not_found", message: "no such loop" });
    return null;
  }
  const owns = () => ctx.app.samePerson(loop.owner, acting.actorId);
  if (
    !(await canAdministerLoop(ctx.app, loop, acting.capability ?? acting)) &&
    !(await asOrgAdmin(ctx.app, acting.capability ?? { actorId: acting.actorId }))
  ) {
    sendJson(ctx.res, 403, { error: "forbidden", message: "you may not administer this loop" });
    return null;
  }
  return { deps, loop, acting, owns };
}

export function readableItems(ctx: ApiCtx, loop: Loop): boolean {
  if (!ctx.capability || parseScopeId(loop.ownerScopeId).kind !== "personal") return true;
  const { actorId, scopeId, audienceScopeId } = ctx.capability;
  if (loop.ownerScopeId === scopeId && ownPrivateConversation(actorId, scopeId, audienceScopeId)) return true;
  sendJson(ctx.res, 403, {
    error: "forbidden",
    message: "A personal loop's details and items require its owner's private conversation.",
  });
  return false;
}

export async function requireLoopOwner(ctx: ApiCtx, owns: () => Promise<boolean>): Promise<boolean> {
  if (ctx.actor?.imp) {
    refuseImpersonated(ctx.res);
    return false;
  }
  if (await owns()) return true;
  sendJson(ctx.res, 403, { error: "forbidden", message: "Only the loop owner can direct its work." });
  return false;
}

export async function loadOwnedLoop(ctx: ApiCtx) {
  const loaded = await loadAdministrable(ctx);
  return loaded && (await requireLoopOwner(ctx, loaded.owns)) ? loaded : null;
}

export async function loadLoopForSignOff(ctx: ApiCtx) {
  const loaded = await loadAdministrable(ctx);
  if (!loaded) return null;
  const owns = async () => (await loaded.owns()) || ctx.app.isRegisteredBot(loaded.loop.owner);
  return (await requireLoopOwner(ctx, owns)) ? loaded : null;
}

async function verifiedBot(ctx: ApiCtx): Promise<boolean> {
  if (!ctx.capability?.botActor) return false;
  const { actorId } = ctx.capability;
  return !isSystemActor(actorId) && ctx.app.isRegisteredBot(actorId);
}

export interface LoopSignOff {
  step: "define" | "enable" | "auto-ship" | "triage" | "destination";
  summary: string;
  personMay: boolean;
  from?: Pick<Loop, "state" | "health" | "quarantineClearedAt">;
}

export async function authorizeDefinition(
  ctx: ApiCtx,
  summary: string,
  steps: readonly LoopSignOff[] = [],
): Promise<boolean> {
  if (ctx.actor?.imp) {
    refuseImpersonated(ctx.res);
    return false;
  }
  const bot = ctx.capability?.botActor === true;
  if (bot && !(await verifiedBot(ctx))) {
    refuseWithoutPerson(ctx.res);
    return false;
  }
  const named: LoopSignOff[] = [
    ...(ctx.capability && !bot ? [{ step: "define" as const, summary, personMay: true }] : []),
    ...steps,
  ];
  return (
    !named.length ||
    requireSignOff(
      ctx,
      named.map((step) => step.summary).join("; "),
      named.every((step) => step.personMay),
      JSON.stringify(named.map(({ step, from }) => [step, from])),
    )
  );
}

export async function loadLoopForWork(ctx: ApiCtx, operation: "stage" | "action") {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded) return null;
  const { loop, acting } = loaded;
  if (operation === "stage" && acting.capability && (await mayStartLoop(ctx.app, loop, acting.capability)))
    return loaded;
  return requirePersonAuthority(ctx) ? loaded : null;
}

export async function requireLoopAuthority(ctx: ApiCtx, deps: LoopServiceDeps, loop: Loop): Promise<boolean> {
  try {
    await boundLoopCron(loop, deps.crons);
  } catch (e) {
    sendJson(ctx.res, 409, { error: "authority_mismatch", message: errMessage(e) });
    return false;
  }
  return true;
}
