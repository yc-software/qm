import type { Api, Model } from "@earendil-works/pi-ai";
import {
  isModelProvider,
  MODEL_PROVIDER_NAMES,
  modelGatewayRequest,
  type ModelGatewayTransportConfig,
} from "./provider-endpoints.ts";
import { isClaudeSubscriptionToken } from "./claude-subscription.ts";
import { customProviderName } from "./custom-providers.ts";
import { isGatewayModelId } from "./gateway-models.ts";
import type { ProviderKeys } from "./model-runtime.ts";
import {
  auxiliaryModelFor,
  auxiliaryModelForProvider,
  CODEX_SUBSCRIPTION_PROVIDER,
  DEFAULT_AGENT_MODEL_ID,
  defaultModel,
  defaultModelForProvider,
  getRequiredModel,
  modelDisplayName,
  personalModelId,
  resolveModel,
} from "./pi-models.ts";
import { currentModelRequestContext, type ModelRequestContext } from "./request-context.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import type { ModelAccount } from "../resolution/config-store.ts";
import { baseModelProviders, configuredModel, type Config } from "../config.ts";
import { swallow } from "../util/errors.ts";

export type ModelBilling = "model_gateway" | "org_key" | "personal_account";

export interface ModelRoute {
  modelId: string;
  model: Model<Api>;
  keys: ProviderKeys;
  gateway?: ModelGatewayTransportConfig;
  billing: ModelBilling;
  source: string;
}

export function modelBilling(viaGateway: boolean, personal: boolean): ModelBilling {
  if (personal) return "personal_account";
  return viaGateway ? "model_gateway" : "org_key";
}

export function accountSource(owner: "Company" | "Personal", provider: string, subscription: boolean): string {
  if (provider === CODEX_SUBSCRIPTION_PROVIDER) return `${owner} ChatGPT subscription`;
  const custom = customProviderName(provider);
  if (custom) return custom;
  if (subscription) return `${owner} ${provider === "anthropic" ? "Claude" : "ChatGPT"} subscription`;
  return `${owner} ${isModelProvider(provider) ? MODEL_PROVIDER_NAMES[provider] : provider} key`;
}

export function gatewaySource(gateway: Pick<ModelGatewayTransportConfig, "name"> | undefined): string {
  return gateway?.name ?? "Shared gateway";
}

function routeSource(billing: ModelBilling, provider: string, keys: ProviderKeys): string {
  return accountSource(
    billing === "personal_account" ? "Personal" : "Company",
    provider,
    isClaudeSubscriptionToken(keys[provider]),
  );
}

export function routeLabel(route: Pick<ModelRoute, "modelId" | "source">): string {
  return `${modelDisplayName(route.modelId)} (billed to: ${route.source})`;
}

export function resolveConfiguredModelId(configured: string | undefined, defaultModelId?: string): string {
  for (const candidate of [configured, defaultModelId]) {
    if (!candidate) continue;
    if (resolveModel(candidate)) return candidate;
    swallow("pi: configured model id not in registry, falling back to default", new Error(candidate));
  }
  return DEFAULT_AGENT_MODEL_ID;
}

export interface ModelRouteOptions {
  modelId?: string;
  defaultModelId?: string;
  resolveBaseModelId?: () => string | undefined;
  resolveFallbackRuntime?: () => RuntimeChoice | undefined;
  companyModelId?: (id: string) => string;
  apiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  modelGateway?: ModelGatewayTransportConfig;
  resolveProviderKeys?: () => Promise<ProviderKeys>;
  ownProviders?: () => Promise<ReadonlySet<string>>;
  personalKeysFor?: (actorId: string, account: ModelAccount | undefined) => Promise<ProviderKeys | undefined>;
}

export function configRouteOptions(config: Config): ModelRouteOptions {
  const defaultModelId =
    configuredModel(config) ?? (config.modelProvider ? defaultModel(undefined, baseModelProviders(config)) : undefined);
  return {
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(config.anthropicApiKey ? { apiKey: config.anthropicApiKey } : {}),
    ...(config.openaiApiKey ? { openaiApiKey: config.openaiApiKey } : {}),
    ...(config.openrouterApiKey ? { openrouterApiKey: config.openrouterApiKey } : {}),
    ...(config.modelGateway ? { modelGateway: config.modelGateway } : {}),
  };
}

export interface ModelRoutes {
  readonly gateway?: ModelGatewayTransportConfig;
  baseModelId(): string;
  utilityModelId(override?: string): string;
  servedId(id: string, personalKeys?: ProviderKeys): string;
  route(modelId: string, personalKeys?: ProviderKeys): Promise<ModelRoute>;
  companyPayers(modelIds: readonly string[]): Promise<Record<string, Pick<ModelRoute, "billing" | "source">>>;
  companyGateway(): Promise<ModelGatewayTransportConfig | undefined>;
  servable(route: ModelRoute): ModelRoute | undefined;
  session(session: { runtime?: { modelId?: string }; providerKeys?: ProviderKeys }): Promise<ModelRoute>;
  utility(modelId?: string): Promise<ModelRoute | undefined>;
  fallback(
    fromModelIds: ReadonlySet<string>,
    providerKeys?: ProviderKeys,
    failureCode?: string,
  ): Promise<(ModelRoute & { runtime: RuntimeChoice }) | undefined>;
}

export function createModelRoutes(opts: ModelRouteOptions = {}): ModelRoutes {
  const baseModelId = () => resolveConfiguredModelId(opts.resolveBaseModelId?.() ?? opts.modelId, opts.defaultModelId);
  const staticKeys: ProviderKeys = opts.resolveProviderKeys
    ? {}
    : {
        ...(opts.apiKey ? { anthropic: opts.apiKey } : {}),
        ...(opts.openaiApiKey ? { openai: opts.openaiApiKey } : {}),
        ...(opts.openrouterApiKey ? { openrouter: opts.openrouterApiKey } : {}),
      };
  const companyKeys = async (): Promise<ProviderKeys> => ({
    ...staticKeys,
    ...(await opts.resolveProviderKeys?.()),
  });
  const companyServedId = (id: string) => (opts.companyModelId ? opts.companyModelId(id) : id);
  const servedId = (id: string, personalKeys?: ProviderKeys) =>
    personalKeys ? personalModelId(id, personalKeys) : companyServedId(id);
  const ownProviders = async () => (opts.modelGateway ? await opts.ownProviders?.() : undefined);
  const gatewayUnless = (own: ReadonlySet<string> | undefined) => (own?.size ? undefined : opts.modelGateway);
  const companyGateway = async () => gatewayUnless(await ownProviders());
  const directModelId = (
    id: string,
    keys: ProviderKeys,
    own: ReadonlySet<string> | undefined,
    utilityCall: boolean,
  ) => {
    const direct = (candidate: string | undefined | false): candidate is string =>
      !!candidate && !isGatewayModelId(candidate) && !!keys[String(resolveModel(companyServedId(candidate))?.provider)];
    if (!own?.size || direct(id)) return id;
    const providers = [...own].filter(isModelProvider);
    const candidates = utilityCall
      ? [auxiliaryModelFor(baseModelId()), ...providers.map(auxiliaryModelForProvider)]
      : [baseModelId(), ...providers.map(defaultModelForProvider)];
    return candidates.find(direct) ?? id;
  };
  const companyAccess = () => Promise.all([companyKeys(), ownProviders()]);
  const route = async (requestedId: string, personalKeys?: ProviderKeys, utilityCall = false): Promise<ModelRoute> =>
    routeWith(requestedId, personalKeys ? [personalKeys] : await companyAccess(), personalKeys, utilityCall);
  const routeWith = (
    requestedId: string,
    [keys, own]: [ProviderKeys, (ReadonlySet<string> | undefined)?],
    personalKeys?: ProviderKeys,
    utilityCall = false,
  ): ModelRoute => {
    const gateway = personalKeys ? undefined : gatewayUnless(own);
    const modelId = personalKeys
      ? personalModelId(requestedId, personalKeys)
      : directModelId(requestedId, keys, own, utilityCall);
    const model = getRequiredModel(personalKeys ? modelId : companyServedId(modelId), !personalKeys);
    const billing = modelBilling(!!modelGatewayRequest(gateway, model), !!personalKeys);
    return {
      modelId,
      model,
      keys,
      ...(gateway ? { gateway } : {}),
      billing,
      source: billing === "model_gateway" ? gatewaySource(gateway) : routeSource(billing, String(model.provider), keys),
    };
  };
  const servable = (r: ModelRoute): ModelRoute | undefined =>
    r.billing === "model_gateway" || r.keys[String(r.model.provider)] ? r : undefined;
  const utilityModelId = (override?: string) => override ?? auxiliaryModelFor(baseModelId());
  const personalUtility = async (override: string | undefined, keys: ProviderKeys) => {
    const provider = keys[CODEX_SUBSCRIPTION_PROVIDER] ? "openai" : Object.keys(keys).find((name) => keys[name]);
    if (!provider) return undefined;
    for (const id of [override, auxiliaryModelForProvider(provider)]) {
      if (!id || resolveModel(id)?.provider !== provider) continue;
      const personal = servable(await route(id, keys));
      if (personal) return personal;
    }
    return undefined;
  };
  const resolvedPersonalKeys = new WeakMap<ModelRequestContext, Promise<ProviderKeys | undefined>>();
  const requestPersonalKeys = () => {
    const context = currentModelRequestContext();
    const { actorId, modelAccount, personalKeys } = context;
    if (personalKeys || !actorId || modelAccount === "company" || !opts.personalKeysFor)
      return Promise.resolve(personalKeys);
    const keys = resolvedPersonalKeys.get(context) ?? opts.personalKeysFor(actorId, modelAccount);
    resolvedPersonalKeys.set(context, keys);
    return keys;
  };
  const utility = async (modelId?: string) => {
    const personalKeys = await requestPersonalKeys();
    return personalKeys
      ? personalUtility(modelId, personalKeys)
      : servable(await route(utilityModelId(modelId), undefined, true));
  };
  return {
    ...(opts.modelGateway ? { gateway: opts.modelGateway } : {}),
    baseModelId,
    utilityModelId,
    servedId,
    route: (modelId, personalKeys) => route(modelId, personalKeys),
    async companyPayers(modelIds) {
      const access = await companyAccess();
      return Object.fromEntries(
        modelIds.map((id) => {
          const { billing, source } = routeWith(id, access);
          return [id, { billing, source }];
        }),
      );
    },
    companyGateway,
    servable,
    session: (session) => route(session.runtime?.modelId ?? baseModelId(), session.providerKeys),
    utility,
    async fallback(fromModelIds, providerKeys, failureCode) {
      const runtime = opts.resolveFallbackRuntime?.();
      const own = providerKeys ? undefined : await opts.ownProviders?.();
      const ownKeyDefaults = own?.size
        ? [baseModelId(), ...[...own].map((p) => isModelProvider(p) && defaultModelForProvider(p))]
        : [];
      for (const id of new Set([runtime?.modelId, ...ownKeyDefaults])) {
        if (!id) continue;
        const served = servedId(id, providerKeys);
        if (fromModelIds.has(id) || fromModelIds.has(served) || !resolveModel(served, !providerKeys)) continue;
        const r = servable(await route(id, providerKeys));
        if (!r || fromModelIds.has(r.modelId) || (failureCode === "model_budget" && r.billing === "model_gateway"))
          continue;
        if (id === runtime?.modelId) return { ...r, runtime: { ...runtime, modelId: r.modelId } };
        if (r.billing === "org_key") return { ...r, runtime: { modelId: r.modelId } };
      }
      return undefined;
    },
  };
}
