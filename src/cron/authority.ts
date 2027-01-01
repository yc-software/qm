import type { TriggerSpec } from "../triggers/run-trigger.ts";

export type TriggerAuthority = Pick<TriggerSpec, "owner" | "ownerScopeId" | "botActor" | "webhookOrigin">;

export function cronTriggerAuthority(cron: TriggerAuthority): TriggerAuthority {
  return {
    owner: cron.owner,
    ownerScopeId: cron.ownerScopeId,
    ...(cron.botActor ? { botActor: true } : {}),
    ...(cron.webhookOrigin ? { webhookOrigin: true } : {}),
  };
}
