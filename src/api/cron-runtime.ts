import type { Cron } from "../triggers/types.ts";
import { isOwnWork } from "../core/turn-origin.ts";
import { NonRetryableTurnError } from "../core/turn-error.ts";
import { isSystemActor } from "../types.ts";
import { errMessage } from "../util/errors.ts";
import { assertCronRuntime, type CronRuntime } from "../cron/runtime.ts";
import { codexSubscriptionModelId } from "../model/pi-models.ts";
import { firesAtMostDaily } from "../cron/schedule.ts";
import { personalRuntimeAccess, runtimeConfigBody, validateRuntimeChoice, type RuntimeDeps } from "./runtime-config.ts";

export type CronRuntimeInput = Pick<
  Cron,
  "runtime" | "owner" | "ownerScopeId" | "botActor" | "loopId" | "action" | "message" | "schedule" | "sessionRef"
> &
  Partial<Pick<Cron, "id" | "sharedFrom">>;

export async function resolveCronRuntime(
  deps: RuntimeDeps,
  cron: CronRuntimeInput,
  personaId?: string,
  now = Date.now(),
): Promise<CronRuntime | null> {
  if (cron.loopId || cron.message !== undefined || !cron.action?.trim()) return null;
  const ownWork = isOwnWork({
    actorId: cron.owner,
    scopeId: cron.ownerScopeId,
    typed: false,
    botActor: cron.botActor,
    personaId,
  });
  const modelAccount = ownWork ? ((await deps.config?.getModelAccountDurable(cron.owner)) ?? "company") : "company";
  const systemWork = cron.botActor || isSystemActor(cron.owner);
  const infrequent = systemWork && firesAtMostDaily(cron.schedule, now);
  const systemPurpose = infrequent && !cron.runtime ? "infrequentCron" : "cron";
  const purpose = systemWork ? systemPurpose : undefined;
  const pin = Boolean(cron.runtime || !systemWork);
  const ctx = { deps };
  try {
    assertCronRuntime(cron);
    await deps.refreshModels?.();
    const access = modelAccount === "company" ? undefined : await personalRuntimeAccess(ctx, cron.owner, modelAccount);
    const snapshot = await runtimeConfigBody(
      ctx,
      cron.ownerScopeId,
      access?.authorize,
      purpose,
      cron.runtime ?? undefined,
      Boolean(cron.runtime),
    );
    const effective = snapshot.effective;
    const alias = codexSubscriptionModelId(effective.modelId);
    const scoped =
      access &&
      alias !== effective.modelId &&
      snapshot.models.includes(alias) &&
      access.route(effective.modelId)?.model === alias
        ? { ...effective, modelId: alias }
        : effective;
    const runtime = cron.runtime ?? (infrequent ? { ...scoped, fastMode: false } : scoped);
    const invalid = cron.runtime ? validateRuntimeChoice(cron.runtime) : null;
    let error: string | undefined;
    if (invalid) error = "Invalid cron runtime: " + invalid;
    else if (modelAccount !== "company" && (!access || !snapshot.models.includes(runtime.modelId)))
      error =
        "Model " +
        runtime.modelId +
        " is unavailable to the cron owner's personal AI account. Reconnect the account or choose an authorized model.";
    else if (pin && !snapshot.models.includes(runtime.modelId))
      error = "Model " + runtime.modelId + " is unavailable in the cron's execution scope.";
    return { runtime, modelAccount, pin, ...(error ? { error } : {}) };
  } catch (error) {
    if (!(error instanceof NonRetryableTurnError)) throw error;
    return { runtime: cron.runtime ?? null, modelAccount, pin, error: errMessage(error) };
  }
}
