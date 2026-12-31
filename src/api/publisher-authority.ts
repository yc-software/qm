import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { botLimited, type RunStore } from "../runs/run-store.ts";
import { personSpokeTurn } from "../core/turn-origin.ts";
import type { DeployGitAccess } from "../deploy/access-token.ts";
import { carriesPersonAuthority } from "./artifact-share.ts";

export function publisherAuthority(claims: CapabilityClaims | undefined): boolean {
  return (
    !!claims &&
    carriesPersonAuthority(claims) &&
    !claims.ephemeral &&
    !claims.deployment &&
    selfReadAudience(claims, claims.actorId).inOwnPrivate
  );
}

export async function activePublisherRun(
  runs: RunStore,
  binding: NonNullable<DeployGitAccess["publisherRun"]>,
  actor: string | undefined,
): Promise<boolean> {
  const run = await runs.get(binding.id);
  return (
    !!run &&
    run.status === "running" &&
    !!run.leaseToken &&
    (run.leaseExpiresAt ?? 0) > Date.now() &&
    run.attempts === binding.attempt &&
    run.request.actor.id === actor &&
    !botLimited(run) &&
    personSpokeTurn(run.request, run.request.conversation.kind)
  );
}
