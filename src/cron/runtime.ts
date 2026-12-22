import type { Cron } from "../triggers/types.ts";
import type { ScopeId } from "../types.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import { thinkingLevelsFor } from "../model/pi-models.ts";
import { isObj } from "../util/objects.ts";

export type RuntimeCheck = (scope: ScopeId, runtime: RuntimeChoice) => Promise<string | null>;

export async function runtimeForFire(
  { ownerScopeId, runtime }: Pick<Cron, "ownerScopeId" | "runtime">,
  check?: RuntimeCheck,
) {
  const runtimeProblem = runtime ? await check?.(ownerScopeId, runtime) : null;
  return { runtimeProblem, runtime: runtimeProblem ? undefined : runtime };
}

export function isCronRuntime(value: unknown): value is RuntimeChoice | null | undefined {
  if (value === undefined || value === null) return true;
  return (
    isObj(value) &&
    Object.keys(value).every((key) => ["modelId", "effortLevel", "fastMode"].includes(key)) &&
    typeof value.modelId === "string" &&
    value.modelId.trim().length > 0 &&
    (value.effortLevel === undefined ||
      (typeof value.effortLevel === "string" &&
        value.effortLevel !== "auto" &&
        thinkingLevelsFor().includes(value.effortLevel))) &&
    (value.fastMode === undefined || typeof value.fastMode === "boolean")
  );
}

export function assertCronRuntime(cron: Pick<Cron, "runtime" | "loopId" | "action" | "message">): void {
  if (!isCronRuntime(cron.runtime))
    throw new Error("runtime requires modelId and optional explicit effortLevel/fastMode; null inherits defaults");
  if (cron.runtime && (cron.loopId || !cron.action?.trim() || cron.message !== undefined))
    throw new Error("runtime overrides require an agent cron task, not a loop or exact-message cron");
}

export function formatCronRuntime(runtime: Cron["runtime"]): string {
  if (!runtime) return "";
  return `${runtime.modelId}${runtime.effortLevel ? ` (${runtime.effortLevel})` : ""}`;
}
