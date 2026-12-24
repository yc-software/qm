import type { Api, Model } from "@earendil-works/pi-ai";
import { isModelProvider, modelGatewayRequest, type ModelGatewayTransportConfig } from "./provider-endpoints.ts";
import { isGatewayModelId } from "./gateway-models.ts";
import type { ProviderKeys } from "./model-runtime.ts";
import {
  auxiliaryModelFor,
  auxiliaryModelForProvider,
  CODEX_SUBSCRIPTION_PROVIDER,
  credentialProvider,
  DEFAULT_AGENT_MODEL_ID,
  defaultModel,
  defaultModelForProvider,
  getRequiredModel,
  modelDisplayName,
  personalModelId,
  resolveModel,
} from "./pi-models.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import { baseModelProviders, configuredModel, type Config } from "../config.ts";
import { swallow } from "../util/errors.ts";
import { ProviderTurnError } from "../core/turn-error.ts";

export type ModelBilling = "model_gateway" | "org_key" | "personal_account";

export interface ModelRoute {
  modelId: string;
  model: Model<Api>;
  keys: ProviderKeys;
  gateway?: ModelGatewayTransportConfig;
  billing: ModelBilling;
  sharedBy?: string;
}

const BILLING_LABELS: Record<ModelBilling, string> = {
  model_gateway: "the shared model gateway",
  org_key: "the organization's own provider key or subscription",
  personal_account: "the person's own account",
};

export function modelBilling(viaGateway: boolean, personal: boolean): ModelBilling {
  if (personal) return "personal_account";
  return viaGateway ? "model_gateway" : "org_key";
}

export function routeLabel(route: Pick<ModelRoute, "modelId" | "billing">): string {
  return `${modelDisplayName(route.modelId)} (billed to ${BILLING_LABELS[route.billing]})`;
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
  companyModelId?: (id: string, keys?: ProviderKeys) => string;
  apiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  modelGateway?: ModelGatewayTransportConfig;
  resolveProviderKeys?: (own?: Promise<OwnProviders | undefined>) => Promise<ProviderKeys>;
  ownProviders?: () => Promise<OwnProviders>;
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

export type OwnProviders = ReadonlyMap<string, { sharedBy?: string }>;

export interface ModelRoutes {
  readonly gateway?: ModelGatewayTransportConfig;
  baseModelId(): string;
  utilityModelId(override?: string): string;
  servedId(id: string, personalKeys?: ProviderKeys): string;
  route(modelId: string, personalKeys?: ProviderKeys): Promise<ModelRoute>;
  companyGateway(): Promise<ModelGatewayTransportConfig | undefined>;
  servable(route: ModelRoute): ModelRoute | undefined;
  session(session: { runtime?: { modelId?: string }; providerKeys?: ProviderKeys }): Promise<ModelRoute>;
  utility(modelId?: string, personalKeys?: ProviderKeys): Promise<ModelRoute | undefined>;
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
  const companyKeys = async (own?: Promise<OwnProviders | undefined>): Promise<ProviderKeys> => ({
    ...staticKeys,
    ...(await opts.resolveProviderKeys?.(own)),
  });
  const companyServedId = (id: string, keys?: ProviderKeys) =>
    opts.companyModelId ? opts.companyModelId(id, keys) : id;
  const servedId = (id: string, personalKeys?: ProviderKeys) =>
    personalKeys ? personalModelId(id, personalKeys) : companyServedId(id);
  const ownProviders = async () => (opts.modelGateway ? await opts.ownProviders?.() : undefined);
  const gatewayUnless = (own: OwnProviders | undefined) => (own?.size ? undefined : opts.modelGateway);
  const companyGateway = async () => gatewayUnless(await ownProviders());
  const directModelId = (id: string, keys: ProviderKeys, own: OwnProviders | undefined, utilityCall: boolean) => {
    const direct = (candidate: string | undefined | false): candidate is string => {
      if (!candidate || isGatewayModelId(candidate)) return false;
      const provider = String(resolveModel(companyServedId(candidate, keys))?.provider);
      return !!keys[provider] || !!own?.get(credentialProvider(provider))?.sharedBy;
    };
    if (!own?.size || direct(id)) return id;
    const providers = [...own.keys()].filter(isModelProvider);
    const candidates = utilityCall
      ? [auxiliaryModelFor(baseModelId()), ...providers.map(auxiliaryModelForProvider)]
      : [baseModelId(), ...providers.map(defaultModelForProvider)];
    return candidates.find(direct) ?? id;
  };
  const route = async (
    requestedId: string,
    personalKeys?: ProviderKeys,
    utilityCall = false,
    turn = false,
  ): Promise<ModelRoute> => {
    const reading = personalKeys ? undefined : opts.ownProviders?.();
    const [shares, keys] = await Promise.all([reading, personalKeys ?? companyKeys(reading)]);
    const own = opts.modelGateway ? shares : undefined;
    const gateway = personalKeys ? undefined : gatewayUnless(own);
    const modelId = personalKeys
      ? personalModelId(requestedId, personalKeys)
      : directModelId(requestedId, keys, own, utilityCall);
    const model = getRequiredModel(personalKeys ? modelId : companyServedId(modelId, keys), !personalKeys);
    const provider = credentialProvider(String(model.provider));
    const sharedBy = shares?.get(provider)?.sharedBy;
    if (
      turn &&
      sharedBy &&
      !keys[String(model.provider)] &&
      !keys[provider === "openai" ? CODEX_SUBSCRIPTION_PROVIDER : provider]
    ) {
      const message = `The ${provider} account ${sharedBy} shared with this workspace yielded no token.`;
      throw new ProviderTurnError(message, { code: "auth", retryable: false, raw: message, provider, sharedBy });
    }
    return {
      modelId,
      model,
      keys,
      ...(gateway ? { gateway } : {}),
      billing: modelBilling(!!modelGatewayRequest(gateway, model), !!personalKeys),
      ...(sharedBy ? { sharedBy } : {}),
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
  const utility = async (modelId?: string, personalKeys?: ProviderKeys) =>
    personalKeys
      ? personalUtility(modelId, personalKeys)
      : servable(await route(utilityModelId(modelId), undefined, true));
  return {
    ...(opts.modelGateway ? { gateway: opts.modelGateway } : {}),
    baseModelId,
    utilityModelId,
    servedId,
    route: (modelId, personalKeys) => route(modelId, personalKeys),
    companyGateway,
    servable,
    session: (session) => route(session.runtime?.modelId ?? baseModelId(), session.providerKeys, false, true),
    utility,
    async fallback(fromModelIds, providerKeys, failureCode) {
      const runtime = opts.resolveFallbackRuntime?.();
      const own = providerKeys ? undefined : await opts.ownProviders?.();
      const ownKeyDefaults = own?.size
        ? [baseModelId(), ...[...own.keys()].map((p) => isModelProvider(p) && defaultModelForProvider(p))]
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
