import type { RuntimeChoice, SessionRoute } from "../../agent/agent.ts";
import type { Session } from "../../types.ts";
import type { ModelAccount } from "../../resolution/config-store.ts";
import { loadPersonalModelAuth } from "../individual-auth-routing.ts";
import { NonRetryableTurnError } from "../turn-error.ts";
import { turnRuntimePurpose } from "../turn-options.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

export interface TurnRuntimeAuthTurn {
  deps: OrchestratorDeps;
  input: OrchestratorInput;
  actor: OrchestratorInput["actor"];
  session: Session;
  automatedTurn: boolean;
  humanInput: boolean;
  modelAccount: ModelAccount;
  swarmBinding: Awaited<ReturnType<NonNullable<OrchestratorDeps["swarms"]>["binding"]>> | undefined;
}

export async function resolveTurnRuntimeAuth(turn: TurnRuntimeAuthTurn) {
  const { deps, input, actor, session, automatedTurn, humanInput, modelAccount: account, swarmBinding } = turn;
  const runtimePurpose = turnRuntimePurpose(
    { surface: input.surface, automated: automatedTurn, infrequentCron: input.infrequentCron },
    !!session.parentSessionId || !!swarmBinding?.member.parentId,
  );
  const purposeDefault = runtimePurpose ? await deps.config.getPurposeRuntimeDurable(runtimePurpose) : undefined;
  const loadRuntimeAuth = async (runtime: Partial<RuntimeChoice>) => {
    const userCredStore = deps.userModelCredentials;
    if (!userCredStore || account === "company")
      return {
        userProviderKeys: undefined,
        userModelOverride: undefined,
        personalAuth: false,
        authLabel: "api-key",
        account: "company" as const,
      };
    const picked = runtime.modelId ?? input.model;
    const personal =
      (await loadPersonalModelAuth(userCredStore, actor.id, account, picked ?? purposeDefault?.modelId)) ??
      (humanInput && picked ? undefined : await loadPersonalModelAuth(userCredStore, actor.id, account, undefined));
    if (!personal)
      throw new NonRetryableTurnError(
        "Your personal AI account is unavailable. Open Settings → AI access to reconnect Claude or ChatGPT / Codex, or choose company access. The chat cannot continue on company access.",
      );
    return {
      userProviderKeys: personal.keys,
      userModelOverride: personal.modelId,
      personalAuth: true,
      authLabel: personal.subscription ? `${personal.subscription}-subscription` : "api-key",
      account,
    };
  };
  const initialRuntimeAuth = loadRuntimeAuth({});
  const sessionAuth = await initialRuntimeAuth.catch(() => undefined);
  const sessionModel = sessionAuth?.userModelOverride ?? input.model;
  const sessionRoute: SessionRoute | undefined = sessionAuth && {
    ...(sessionModel ? { runtime: { modelId: sessionModel } } : {}),
    ...(sessionAuth.userProviderKeys ? { providerKeys: sessionAuth.userProviderKeys, runtimePinned: true } : {}),
    ...(runtimePurpose ? { runtimePurpose } : {}),
  };
  return {
    runtimePurpose,
    purposeDefault,
    loadRuntimeAuth,
    initialRuntimeAuth,
    sessionAuth,
    sessionModel,
    sessionRoute,
  };
}
