import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createParser } from "eventsource-parser";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  calculateCost,
  InMemoryCredentialStore,
  type Api,
  type Context,
  type Model,
  type ModelsApiStreamOptions,
  type ModelsSimpleStreamOptions,
  type ProviderHeaders,
  type Usage,
} from "@earendil-works/pi-ai";
import type { LlmCallUsage } from "../sessions/session-store.ts";
import { claudeSubscriptionBetas, claudeSubscriptionHeaders } from "./claude-subscription.ts";
import { gatewayModelsJson, gatewayModelsVersion } from "./gateway-models.ts";
import {
  customModelsJson,
  customProvidersVersion,
  hasCustomModelPrefix,
  resolveCustomModel,
} from "./custom-providers.ts";
import {
  GatewayModelUnavailableError,
  ModelUnavailableError,
  modelGatewayRequest,
  type ModelGatewayTransportConfig,
  type ModelRequestPurpose,
} from "./provider-endpoints.ts";
import {
  CODEX_SUBSCRIPTION_PROVIDER,
  codexProviderModelId,
  modelRequestOverrides,
  modelSupportsFastMode,
  resolveModel,
} from "./pi-models.ts";
import { captureProviderResponse } from "./provider-capture.ts";
import { providerTurnError } from "./provider-error.ts";
import { PrivateNetworkAddressError, publicFetch } from "../util/network.ts";
import { errMessage } from "../util/errors.ts";
import { perTenant } from "../tenants/cache.ts";
import { isRecord } from "../agent/provider-payload.ts";

export function piUsageToCallUsage(
  u: Partial<Usage> | undefined,
  model: Model<Api> | undefined,
  fast: boolean | undefined,
  servedTier: string | undefined,
): LlmCallUsage | null {
  if (!u) return null;
  const row: LlmCallUsage = {
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    totalTokens: u.totalTokens ?? 0,
    costUsd: u.cost?.total ?? 0,
  };
  if (!model?.cost) return row;
  const priced = (card: Model<Api>) =>
    calculateCost(card, {
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      ...(typeof u.cacheWrite1h === "number" ? { cacheWrite1h: Math.min(u.cacheWrite1h, row.cacheWrite) } : {}),
      totalTokens: row.totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }).total;
  const request = modelRequestOverrides(model.id);
  if (request && servedTier && servedTier !== request.service_tier) {
    const base = resolveModel(request.model);
    const listed = priced(model);
    if (base?.cost && listed) row.costUsd = (priced(base) * row.costUsd) / listed;
    return row;
  }
  const servedFast = model.api === "anthropic-messages" && servedTier ? servedTier === "fast" : fast && !servedTier;
  if (servedFast) row.costUsd = priced({ ...model, cost: scaleCost(model.cost, FAST_COST_MULTIPLIER) } as Model<Api>);
  return row;
}

export interface ProviderKeys {
  anthropic?: string;
  openai?: string;
  openrouter?: string;
  [provider: string]: string | undefined;
}

const customModelFiles = perTenant<{ cached?: { version: string; path: string | null } }>(() => ({}));
function customModelsPath(): string | null {
  const files = customModelFiles();
  const version = `${customProvidersVersion()}:${gatewayModelsVersion()}`;
  if (files.cached?.version === version) return files.cached.path;
  const providers = { ...customModelsJson()?.providers, ...gatewayModelsJson() };
  const custom = Object.keys(providers).length ? { providers } : undefined;
  let path: string | null = null;
  if (custom) {
    path = join(mkdtempSync(join(tmpdir(), "pi-custom-models-")), "models.json");
    writeFileSync(path, JSON.stringify(custom));
  }
  files.cached = { version, path };
  return path;
}

function withoutServiceTier(body: RequestInit["body"]): string | undefined {
  if (typeof body !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !("service_tier" in parsed)) return undefined;
  delete parsed.service_tier;
  return JSON.stringify(parsed);
}

const OPENING_STREAM_EVENTS = new Set(["response.created", "response.in_progress", "response.queued"]);

async function openingStreamEvent(response: Response): Promise<unknown> {
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let first: unknown;
  const parser = createParser({
    onEvent: (message) => {
      if (first !== undefined) return;
      let data: unknown;
      try {
        data = JSON.parse(message.data);
      } catch {
        data = null;
      }
      if (!isRecord(data) || !OPENING_STREAM_EVENTS.has(String(data.type))) first = data;
    },
  });
  while (first === undefined) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.feed(decoder.decode(value, { stream: true }));
  }
  void reader.cancel();
  return first;
}

async function refusesServiceTier(response: Response): Promise<boolean> {
  let parsed: unknown;
  if (response.status === 400)
    parsed = await response
      .clone()
      .json()
      .catch(() => undefined);
  else if (response.ok && response.headers.get("content-type")?.includes("text/event-stream"))
    parsed = await openingStreamEvent(response);
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  return error?.param === "service_tier" || String(error?.message ?? "").includes("service_tier");
}

function defaultTierOnRefusal(
  send: typeof globalThis.fetch,
  refusedProviders: Set<string>,
  provider: string,
): typeof globalThis.fetch {
  const resend = (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit, body: string) => {
    const headers = new Headers(init.headers);
    headers.delete("content-length");
    return send(input, { ...init, headers, body });
  };
  return async (input, init) => {
    if (init && refusedProviders.has(provider)) {
      const body = withoutServiceTier(init.body);
      if (body !== undefined) return resend(input, init, body);
    }
    const response = await send(input, init);
    const body = init ? withoutServiceTier(init.body) : undefined;
    if (!init || body === undefined || !(await refusesServiceTier(response))) return response;
    void response.body?.cancel();
    refusedProviders.add(provider);
    console.error(`[model] ${provider} refused the requested service tier on this key; resending on the default tier`);
    return resend(input, init, body);
  };
}

export async function buildModelRuntime(
  keys: ProviderKeys,
  modelGateway?: ModelGatewayTransportConfig,
  purpose?: ModelRequestPurpose,
  cacheRetention?: "long",
): Promise<ModelRuntime> {
  await modelGateway?.refresh?.();
  const { [CODEX_SUBSCRIPTION_PROVIDER]: subscriptionToken, ...apiKeys } = keys;
  const credentials = new InMemoryCredentialStore();
  if (subscriptionToken)
    await credentials.modify(CODEX_SUBSCRIPTION_PROVIDER, async () => ({
      type: "oauth",
      access: subscriptionToken,
      refresh: "",
      expires: Number.MAX_SAFE_INTEGER,
    }));
  const modelsPath = customModelsPath();
  const runtime = await ModelRuntime.create({ credentials, modelsPath });
  for (const [provider, apiKey] of Object.entries(apiKeys)) {
    if (apiKey) await runtime.setRuntimeApiKey(provider, apiKey);
  }
  if (modelGateway) {
    const providers = new Set(
      Object.keys(modelGateway.models).flatMap((id) => {
        const model = resolveModel(id);
        return model ? [model.provider] : [];
      }),
    );
    const hasConfiguredAuth = runtime.hasConfiguredAuth.bind(runtime);
    runtime.hasConfiguredAuth = (provider) => providers.has(provider) || hasConfiguredAuth(provider);
    const checkAuth = runtime.checkAuth.bind(runtime);
    runtime.checkAuth = async (provider) =>
      providers.has(provider) ? { type: "api_key", source: "model gateway" } : checkAuth(provider);
    const getAuth = runtime.getAuth.bind(runtime);
    runtime.getAuth = (async (model, overrides) => {
      if (typeof model === "string") return getAuth(model, overrides);
      const request = modelGatewayRequest(modelGateway, model, purpose);
      if (request)
        return {
          auth: { apiKey: request.apiKey, headers: { ...model.headers, ...request.headers } },
          source: "model gateway",
        };
      return getAuth(model, overrides);
    }) as typeof runtime.getAuth;
  }
  const refusedTierProviders = new Set<string>();
  const route = <T extends ModelsSimpleStreamOptions | undefined>(
    model: Model<Api>,
    options: T,
  ): { model: Model<Api>; options: T } => {
    const request = modelGatewayRequest(modelGateway, model, purpose);
    const custom = request ? undefined : resolveCustomModel(model.id);
    const unregistered = !request && !custom && hasCustomModelPrefix(model.id);
    const providerModelId =
      model.provider === CODEX_SUBSCRIPTION_PROVIDER
        ? codexProviderModelId(model.id)
        : (modelRequestOverrides(model.id)?.model ?? custom?.upstreamId ?? model.id);
    const routedModel = request?.model ?? withRequestHeaders(model, true, false, apiKeys[String(model.provider)]);
    let target: (() => Promise<string>) | undefined;
    if (request)
      target = async () => {
        await modelGateway?.refresh?.();
        const current = modelGatewayRequest(modelGateway, model, purpose);
        if (!current) throw new GatewayModelUnavailableError(model.id);
        return current.target;
      };
    else if (providerModelId !== model.id || unregistered)
      target = async () => {
        if (unregistered) throw new ModelUnavailableError(model.id);
        return providerModelId;
      };
    const onPayload = async (payload: unknown) => {
      const transformed = options?.onPayload ? await options.onPayload(payload, model) : undefined;
      let body = transformed === undefined ? payload : transformed;
      if (cacheRetention) body = shortConversationCache(body, model.api);
      body = applyThinkingBinding(body, routedModel);
      if (!target) return body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("model request payload must be an object");
      }
      return { ...body, ...modelRequestOverrides(model.id), model: await target() };
    };
    const base = { ...options, disableContinuation: true, ...(cacheRetention ? { cacheRetention } : {}), onPayload };
    if (request) {
      const routed = {
        ...base,
        apiKey: request.apiKey,
        transformHeaders: async (headers: ProviderHeaders) => ({
          ...(options?.transformHeaders ? await options.transformHeaders(headers) : headers),
          ...request.headers,
        }),
      } as T;
      return { model: routedModel, options: routed };
    }
    const send: typeof globalThis.fetch = hasCustomModelPrefix(model.id)
      ? (input, init) =>
          publicFetch(input as string | URL, init).catch((error: unknown) => {
            if (error instanceof PrivateNetworkAddressError)
              console.error(`[model] custom provider ${String(model.provider)}: ${errMessage(error)}`);
            throw error;
          })
      : (input, init) => (options?.fetch ?? globalThis.fetch)(input, init);
    let fetch = hasCustomModelPrefix(model.id) ? send : undefined;
    if (String(model.api).startsWith("openai"))
      fetch = defaultTierOnRefusal(send, refusedTierProviders, String(model.provider));
    const direct = { ...base, ...(fetch ? { fetch } : {}) } as T;
    return { model: routedModel, options: direct };
  };
  const stream = runtime.stream.bind(runtime);
  runtime.stream = (<TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ) => {
    const routed = route(model, options as ModelsSimpleStreamOptions | undefined);
    const capture = captureProviderResponse(routed.model, routed.options);
    return capture.annotate(
      stream(routed.model as Model<TApi>, context, capture.options as unknown as ModelsApiStreamOptions<TApi>),
    );
  }) as typeof runtime.stream;
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = ((model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) => {
    const routed = route(model, options);
    const capture = captureProviderResponse(routed.model, routed.options);
    return capture.annotate(streamSimple(routed.model, context, capture.options));
  }) as typeof runtime.streamSimple;
  return runtime;
}

export async function probeModel(
  model: Model<Api>,
  keys: ProviderKeys,
  signal: AbortSignal,
  fastMode = false,
  modelGateway?: ModelGatewayTransportConfig,
): Promise<void> {
  const runtime = await buildModelRuntime(keys, modelGateway, "probe");
  signal.throwIfAborted();
  const candidate = withRequestHeaders(model, !modelGateway?.models[model.id], fastMode);
  const response = await runtime
    .streamSimple(
      candidate,
      {
        systemPrompt: "This is a connection check. Reply OK. Do not call tools.",
        messages: [{ role: "user", content: "Reply OK.", timestamp: Date.now() }],
        tools: [
          {
            name: "connection_check",
            description: "A synthetic tool for verifying request compatibility. Do not call it.",
            parameters: Type.Object({}),
          },
        ],
      },
      {
        maxTokens: Math.min(128, model.maxTokens),
        signal,
        maxRetryDelayMs: 1,
        onPayload: (payload) => applyFastSpeed(payload, fastMode, model.api),
      },
    )
    .result();
  signal.throwIfAborted();
  if (response.stopReason === "aborted") throw new DOMException("Model verification was aborted", "AbortError");
  if (response.stopReason === "error") throw providerTurnError(response);
  if (response.stopReason !== "stop" || !response.content.some((part) => part.type === "text" && part.text.trim()))
    throw new Error("Model verification did not produce a completed text response");
}

const FAST_MODE_BETA = "fast-mode-2026-02-01";
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const THINKING_BINDING = { prefix_mismatch_behavior: "drop_block" } as const;

export const FAST_COST_MULTIPLIER = 2;

function scaleCost<T>(cost: T, factor: number): T {
  if (!cost || typeof cost !== "object") return cost;
  const out: Record<string, unknown> = { ...(cost as Record<string, unknown>) };
  for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
    if (typeof out[key] === "number") out[key] = (out[key] as number) * factor;
  }
  if (Array.isArray(out.tiers)) out.tiers = out.tiers.map((t) => scaleCost(t, factor));
  return out as T;
}

export function wantsFastMode(fastMode: boolean | undefined, modelId: string | undefined): boolean {
  return fastMode === true && modelSupportsFastMode(modelId);
}

function thinkingBindingApplies(model: Pick<Model<Api>, "api" | "compat"> | undefined): boolean {
  return (
    model?.api === "anthropic-messages" &&
    (model.compat as { forceAdaptiveThinking?: unknown } | undefined)?.forceAdaptiveThinking === true
  );
}

export function applyThinkingBinding<T>(
  payload: T,
  model: (Pick<Model<Api>, "headers"> & Partial<Pick<Model<Api>, "thinkingLevelMap">>) | undefined,
): T {
  if (!payload || typeof payload !== "object") return payload;
  if (!model?.headers?.["anthropic-beta"]?.split(",").includes(THINKING_BINDING_BETA)) return payload;
  const thinking =
    (payload as { thinking?: { type?: unknown } }).thinking ??
    (model.thinkingLevelMap?.off === null ? { type: "adaptive", display: "summarized" } : undefined);
  if (thinking?.type === "adaptive") {
    (payload as Record<string, unknown>).thinking = { ...thinking, block_binding: THINKING_BINDING };
  }
  return payload;
}

function shortConversationCache(payload: unknown, api: Api): unknown {
  const messages = (payload as { messages?: Array<{ content?: unknown }> } | undefined)?.messages;
  const breakpoint = (api === "anthropic-messages" && Array.isArray(messages) ? messages : [])
    .flatMap((message) =>
      Array.isArray(message?.content) ? (message.content as Array<{ cache_control?: object }>) : [],
    )
    .findLast((block) => block?.cache_control);
  if (breakpoint) breakpoint.cache_control = { type: "ephemeral" };
  return payload;
}

export function applyFastSpeed<T>(payload: T, fast: boolean | undefined, api?: string): T {
  if (fast && payload && typeof payload === "object") {
    if (api && api.toLowerCase().startsWith("openai")) {
      (payload as Record<string, unknown>).service_tier = "priority";
    } else {
      (payload as Record<string, unknown>).speed = "fast";
    }
  }
  return payload;
}

export function withRequestHeaders(model: Model<Api>, direct: boolean, fast: boolean, apiKey?: string): Model<Api> {
  const api = String((model as { api?: unknown }).api ?? "").toLowerCase();
  if (api.startsWith("openai")) return model;
  const identity = direct ? claudeSubscriptionHeaders(apiKey) : undefined;
  const betas = [
    ...(thinkingBindingApplies(model) ? [THINKING_BINDING_BETA] : []),
    ...(fast && direct ? [FAST_MODE_BETA] : []),
  ];
  if (!betas.length) return identity ? { ...model, headers: { ...model.headers, ...identity } } : model;
  const prior = model.headers?.["anthropic-beta"];
  const beta = [
    ...new Set([
      ...(direct ? claudeSubscriptionBetas(apiKey) : []),
      ...(prior ? prior.split(",").map((value) => value.trim()) : []),
      ...betas,
      ...(direct && (model.compat as { allowedFallbackModels?: unknown[] } | undefined)?.allowedFallbackModels?.length
        ? [SERVER_SIDE_FALLBACK_BETA]
        : []),
    ]),
  ].join(",");
  return { ...model, headers: { ...model.headers, ...identity, "anthropic-beta": beta } };
}

export function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
