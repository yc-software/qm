import type { ScopedConfigStore, TurnRuntimePurpose } from "../resolution/config-store.ts";
import {
  defaultModel,
  fastModeModelIds,
  modelSupported,
  resolveModel,
  safeModelMetadata,
  supportedEffortLevel,
  thinkingLevelsFor,
  modelUnavailableReason,
  THINKING_LEVELS,
} from "../model/pi-models.ts";
import type { ScopeId, TurnRuntime } from "../types.ts";
import type { ModelRoute } from "../model/model-route.ts";
import type { Agent, AgentTurnInput, RuntimeChoice, SessionRoute } from "./agent.ts";
import { NonRetryableTurnError } from "../core/turn-error.ts";
import { governGoal, type GoalGovernorInput } from "./goal.ts";
import { infrequentCronTurn, turnRuntimePurpose } from "../core/turn-options.ts";

export const NON_INTERACTIVE_THINKING_LEVEL = "xhigh";
export const NON_INTERACTIVE_FAST_MODE = false;

export function turnModelOptions(input: {
  automated: boolean;
  surface?: string;
  infrequentCron?: boolean;
  thinkingLevel?: string;
  fastMode?: boolean;
}): {
  thinkingLevel?: string;
  fastMode?: boolean;
} {
  const chatDefaults = infrequentCronTurn(input);
  const nonInteractiveDefaults = input.automated && !chatDefaults && turnRuntimePurpose(input) !== "cron";
  let thinkingLevel = input.thinkingLevel;
  if (!thinkingLevel && nonInteractiveDefaults) thinkingLevel = NON_INTERACTIVE_THINKING_LEVEL;
  let fastMode = input.fastMode;
  if (typeof fastMode !== "boolean" && (nonInteractiveDefaults || chatDefaults)) fastMode = NON_INTERACTIVE_FAST_MODE;
  return {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(typeof fastMode === "boolean" ? { fastMode } : {}),
  };
}

function normalizeRuntimeChoice(choice: RuntimeChoice): RuntimeChoice {
  if (
    (choice.effortLevel === "adaptive" || choice.effortLevel === "default") &&
    !thinkingLevelsFor(choice.modelId).includes(choice.effortLevel)
  )
    throw new NonRetryableTurnError(`${choice.effortLevel} reasoning is not supported by ${choice.modelId}`);
  const effortLevel = choice.effortLevel && supportedEffortLevel(choice.modelId, choice.effortLevel);
  return {
    modelId: choice.modelId,
    ...(effortLevel ? { effortLevel } : {}),
    ...(typeof choice.fastMode === "boolean"
      ? { fastMode: choice.fastMode && fastModeModelIds().includes(choice.modelId) }
      : {}),
  };
}

export function storedChoice(stored: RuntimeChoice): RuntimeChoice {
  return {
    modelId: stored.modelId,
    ...(stored.effortLevel ? { effortLevel: stored.effortLevel } : {}),
    ...(typeof stored.fastMode === "boolean" ? { fastMode: stored.fastMode } : {}),
  };
}

type ResolvedRuntime = RuntimeChoice & { settingModelId?: string };

export async function readChatRuntimeSettings(
  config: ScopedConfigStore,
  orgScopeId: ScopeId,
  scope: ScopeId,
  fallback: RuntimeChoice,
) {
  const [orgStored, scopedStored, orgLegacy, scopedLegacy] = await Promise.all([
    config.getRuntimeSelectionDurable(orgScopeId),
    scope === orgScopeId ? null : config.getRuntimeSelectionDurable(scope),
    config.getBaseModelOwnDurable(orgScopeId),
    scope === orgScopeId ? null : config.getBaseModelOwnDurable(scope),
  ]);
  const org = orgStored ? storedChoice(orgStored) : { modelId: orgLegacy ?? fallback.modelId };
  const legacy = scopedLegacy ? { modelId: scopedLegacy } : undefined;
  const scoped = scopedStored ? storedChoice(scopedStored) : legacy;
  return { org, scoped, catalogModelIds: [scopedStored?.modelId, orgStored?.modelId] };
}

export async function hydrateRuntimeCandidates(
  candidates: readonly (string | undefined)[],
  hydrate?: () => Promise<unknown>,
): Promise<void> {
  if (hydrate && candidates.some((modelId) => modelId && !resolveModel(modelId))) await hydrate();
}

export function effectiveChatSetting(
  { org, scoped }: Awaited<ReturnType<typeof readChatRuntimeSettings>>,
  fallback: RuntimeChoice,
) {
  const safeFallback = modelSupported(fallback.modelId) ? fallback : { modelId: defaultModel(fallback.modelId) };
  const base = modelSupported(org.modelId) ? org : safeFallback;
  const configured = scoped ?? org;
  const unavailable = modelUnavailableReason(configured.modelId);
  const choice = modelSupported(configured.modelId) ? configured : base;
  return { choice, configured, settingModelId: unavailable ? configured.modelId : choice.modelId };
}

export async function resolveRuntimeChoice(
  config: ScopedConfigStore,
  orgScopeId: ScopeId,
  scope: ScopeId,
  fallback: RuntimeChoice,
  requested?: Partial<RuntimeChoice>,
  hydrateModelCatalog?: () => Promise<unknown>,
  purpose?: TurnRuntimePurpose,
  conversation?: { runtime?: Pick<TurnRuntime, "modelId" | "settingModelId"> },
): Promise<ResolvedRuntime> {
  const sessionRuntime = purpose ? undefined : conversation?.runtime;
  if (purpose === "infrequentCron") scope = orgScopeId;
  const [settings, purposeRuntime] = await Promise.all([
    readChatRuntimeSettings(config, orgScopeId, scope, fallback),
    purpose ? config.getPurposeRuntimeDurable(purpose) : undefined,
  ]);
  await hydrateRuntimeCandidates(
    [requested?.modelId, purposeRuntime?.modelId, sessionRuntime?.modelId, ...settings.catalogModelIds],
    hydrateModelCatalog,
  );
  if (purposeRuntime) {
    const explicit = Object.fromEntries(Object.entries(requested ?? {}).filter(([, value]) => value !== undefined));
    const stored =
      purposeRuntime.fastMode && !fastModeModelIds().includes(purposeRuntime.modelId)
        ? { ...purposeRuntime, fastMode: false }
        : purposeRuntime;
    const choice: RuntimeChoice = { ...stored, ...explicit };
    if (!modelSupported(choice.modelId)) throw new NonRetryableTurnError(`runtime ${choice.modelId} is not approved`);
    const unavailable = modelUnavailableReason(choice.modelId);
    if (unavailable) throw new NonRetryableTurnError(`${choice.modelId}: ${unavailable}`);
    if (choice.effortLevel !== undefined && !THINKING_LEVELS.includes(choice.effortLevel as never))
      throw new NonRetryableTurnError(`${choice.effortLevel} reasoning is not supported by ${choice.modelId}`);
    if (choice.fastMode && !fastModeModelIds().includes(choice.modelId))
      throw new NonRetryableTurnError(`fast mode is not supported by ${choice.modelId}`);
    return normalizeRuntimeChoice(choice);
  }
  if (purpose === "cron")
    requested = { effortLevel: NON_INTERACTIVE_THINKING_LEVEL, fastMode: NON_INTERACTIVE_FAST_MODE, ...requested };
  const { choice: setting, configured, settingModelId } = effectiveChatSetting(settings, fallback);
  const settingSnapshot = !purpose && conversation ? { settingModelId } : {};
  const sessionModelId = sessionRuntime?.modelId;
  const sessionStored =
    sessionModelId &&
    sessionRuntime.settingModelId === settingModelId &&
    modelSupported(sessionModelId) &&
    !modelUnavailableReason(sessionModelId)
      ? { modelId: sessionModelId }
      : undefined;
  const configuredId = requested?.modelId ?? sessionStored?.modelId ?? configured.modelId;
  const unavailableReason = modelUnavailableReason(configuredId);
  if (unavailableReason) throw new NonRetryableTurnError(`${configuredId}: ${unavailableReason}`);
  if (requested?.modelId && !modelSupported(requested.modelId))
    throw new NonRetryableTurnError(`runtime ${requested.modelId} is not approved`);
  const inherited = sessionStored && requested?.modelId === undefined ? sessionStored : setting;
  return { ...normalizeRuntimeChoice({ ...inherited, ...requested }), ...settingSnapshot };
}

function sourceChangeNote(previous: TurnRuntime | undefined, current: ModelRoute | undefined): string {
  if (!previous?.source || !current || previous.source === current.source) return "";
  if (previous.billing === "model_gateway" && current.billing === "model_gateway") return "";
  return `<environment>\nInference source changed since the last turn here: was "${previous.source}", now "${current.source}". This is who pays for the model. In a one-to-one conversation, mention it in a few words in your reply. With several people here it can change with whoever asked, so say it only if someone asks. The runtime tool's get lists each model's source.\n</environment>`;
}

export function withResolvedRuntime(
  agent: Agent,
  resolve: (input: AgentTurnInput, routedBy: (ruleId: string) => void) => ResolvedRuntime | Promise<ResolvedRuntime>,
  resolveSession: (route: SessionRoute) => Promise<RuntimeChoice>,
  resolveRoute?: (route: SessionRoute) => Promise<ModelRoute>,
): Agent {
  const resolved = <I extends SessionRoute, R>(call: ((input: I) => Promise<R>) | undefined) =>
    call && (async (input: I) => call({ ...input, runtime: await resolveSession(input) }));
  const compactHistory = resolved(agent.compactHistory?.bind(agent));
  const shouldRespond = resolved(agent.shouldRespond?.bind(agent));
  return {
    ...agent,
    ...(compactHistory ? { compactHistory } : {}),
    ...(shouldRespond ? { shouldRespond } : {}),
    async runTurn(input) {
      let routedBy: string | undefined;
      const { settingModelId, ...choice } = await resolve(input, (ruleId) => {
        routedBy = ruleId;
      });
      const label = safeModelMetadata(choice.modelId)?.label;
      const modelRoute = await resolveRoute?.({ ...input, runtime: choice });
      const environment = [input.environment, sourceChangeNote(input.session.runtime, modelRoute)]
        .filter(Boolean)
        .join("\n");
      input.onRuntime?.({
        modelId: choice.modelId,
        ...(label ? { label } : {}),
        ...(routedBy ? { change: { rule: routedBy } } : {}),
        ...(settingModelId ? { settingModelId } : {}),
        ...(modelRoute ? { source: modelRoute.source, billing: modelRoute.billing } : {}),
      });
      const judge = agent.judge;
      return agent.runTurn({
        ...input,
        ...(environment ? { environment } : {}),
        ...(modelRoute ? { modelRoute } : {}),
        runtime: choice,
        tools: input.runtimeControl
          ? { ...input.tools, runtime: (request, signal) => input.runtimeControl!(choice, request, signal) }
          : input.tools,
        ...(judge ? { governGoal: (goalInput: GoalGovernorInput) => governGoal(judge, goalInput, input.cancel) } : {}),
      });
    },
  };
}
