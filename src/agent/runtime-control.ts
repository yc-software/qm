import type { RuntimeChoice } from "./agent.ts";
import type { RuntimeService, RuntimeServiceOptions } from "./runtime-types.ts";
import type { App } from "../api/app.ts";
import {
  personalRuntimeAccess,
  runtimeConfigBody,
  validateRuntimeChoice,
  withPersonalSources,
  type RuntimeDeps,
} from "../api/runtime-config.ts";
import { carriesPersonAuthority } from "../api/artifact-share.ts";
import { currentModelRequestContext } from "../model/request-context.ts";
import { parseScopeId } from "../types.ts";
import { fastModeModelIds, supportedEffortLevel } from "../model/pi-models.ts";

export function createRuntimeService(deps: RuntimeDeps, app: Pick<App, "authorizesCapabilityScope">): RuntimeService {
  return async (
    claims,
    active,
    request,
    { authorizeChoice, individualAuth, signal, cronFire, purpose, defaults }: RuntimeServiceOptions = {},
  ) => {
    if (!deps.config) return { ok: false, error: "runtime_unavailable" };
    const scope = parseScopeId(claims.scopeId);
    if (
      scope.kind === "org" ||
      (scope.kind === "personal" && scope.ref !== claims.actorId) ||
      !(await app.authorizesCapabilityScope(claims))
    )
      return { ok: false, error: "forbidden" };
    await deps.refreshModels?.();
    purpose ??= cronFire ? "cron" : undefined;
    const [offered, personal] = await Promise.all([
      runtimeConfigBody({ deps }, claims.scopeId, individualAuth ? authorizeChoice : undefined, purpose, defaults),
      individualAuth
        ? personalRuntimeAccess({ deps }, claims.actorId, currentModelRequestContext().modelAccount)
        : undefined,
    ]);
    const snapshot = personal ? withPersonalSources(offered, personal.route) : offered;
    if (request.action === "get")
      return {
        ok: true,
        active,
        ...snapshot,
        taskLifetime:
          "The current request or cron fire, including retries and runtime handoffs. Future requests and fires use their configured defaults.",
      };
    const lifetime = request.lifetime ?? "task";
    if (!carriesPersonAuthority(claims)) return { ok: false, error: "authority_required" };
    const candidates = snapshot.models;
    let modelId = request.model ?? active.modelId;
    if (!candidates.includes(modelId)) {
      const query = modelId.toLowerCase();
      const matches = candidates.filter((id) => {
        const meta = snapshot.modelCatalog[id];
        return [id, meta?.name, meta?.label, meta?.buttonLabel].some((label) => label?.toLowerCase() === query);
      });
      if (matches.length !== 1)
        return {
          ok: false,
          error: matches.length ? "model_ambiguous" : "model_unavailable",
          candidates: matches.length ? matches : candidates,
        };
      modelId = matches[0]!;
    }
    const choice: RuntimeChoice = {
      modelId,
      effortLevel: request.effort ?? supportedEffortLevel(modelId, active.effortLevel ?? "auto") ?? "auto",
      fastMode: request.fastMode ?? (Boolean(active.fastMode) && fastModeModelIds().includes(modelId)),
    };
    const error = validateRuntimeChoice(choice);
    if (error) return { ok: false, error };
    const authError = await authorizeChoice?.(choice);
    if (authError) return { ok: false, error: "account_runtime_unavailable", message: authError };
    if (signal?.aborted) return { ok: false, error: "cancelled" };
    if (lifetime === "scope") await deps.config.setRuntimeSelection(claims.scopeId, choice);
    return { ok: true, handoff: { choice, lifetime } };
  };
}
