import type { TriggerSpec } from "../triggers/run-trigger.ts";
import { audienceMismatch } from "../auth/self-read-audience.ts";
import { parseScopeId, scopeId, type Destination, type ScopeId } from "../types.ts";

type TriggerAuthority = Pick<TriggerSpec, "owner" | "ownerScopeId" | "botActor">;

export function cronTriggerAuthority(cron: TriggerAuthority): TriggerAuthority {
  return {
    owner: cron.owner,
    ownerScopeId: cron.ownerScopeId,
    ...(cron.botActor ? { botActor: true } : {}),
  };
}

export function cronAudienceMismatch(cron: {
  owner: string;
  ownerScopeId: ScopeId;
  destination?: Destination;
}): string | undefined {
  const { kind } = parseScopeId(cron.ownerScopeId);
  const fireScope = kind === "channel" || kind === "group" ? cron.ownerScopeId : scopeId("personal", cron.owner);
  return audienceMismatch(cron.owner, fireScope, cron.destination);
}
