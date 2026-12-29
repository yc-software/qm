import { z } from "zod";
import { gatewayModelCatalog } from "./gateway-models.ts";
import {
  modelSupported,
  registerOpenRouterCatalogModel,
  resolveModel,
  selectableBaseModels,
  overlayModelCatalog,
} from "./pi-models.ts";
import { customModelCatalog } from "./custom-providers.ts";
import { readBoundedText } from "../util/bytes.ts";

export interface ModelCatalogEntry {
  id: string;
  name: string;
  provider: string;
}

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models?supported_parameters=tools&sort=most-popular";
const OPENROUTER_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:+-]*$/;

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;

interface CacheEntry {
  dynamic?: ModelCatalogEntry[];
  expiresAt: number;
  inFlight?: Promise<ModelCatalogEntry[]>;
}

const cache = new WeakMap<typeof fetch, CacheEntry>();

export function builtInModelCatalog(dynamic: readonly ModelCatalogEntry[] = []): ModelCatalogEntry[] {
  const builtIns = selectableBaseModels().flatMap((model) => {
    const provider = resolveModel(model.id)?.provider;
    return provider === "anthropic" || provider === "openai" || provider === "openrouter"
      ? [{ ...model, provider: provider as string }]
      : [];
  });
  const known = new Set(builtIns.map((model) => model.id));
  return [
    ...builtIns,
    ...[...overlayModelCatalog(), ...customModelCatalog(), ...gatewayModelCatalog(), ...dynamic].filter(
      (model) => !known.has(model.id) && known.add(model.id),
    ),
  ];
}

const numeric = z.union([z.number(), z.string()]).transform(Number);
const count = numeric.refine((n) => Number.isSafeInteger(n) && n > 0);
const perMillion = numeric.transform((rate) => rate * 1_000_000).refine((n) => Number.isFinite(n) && n >= 0);

const openRouterModel = z.object({
  id: z.string().regex(OPENROUTER_MODEL_ID_RE),
  name: z.string().min(1),
  supported_parameters: z.array(z.unknown()).refine((params) => params.includes("tools")),
});

const openRouterLimits = z.object({
  context_length: count,
  top_provider: z.object({ max_completion_tokens: count }),
  pricing: z.object({ prompt: perMillion, completion: perMillion }),
  architecture: z.object({ input_modalities: z.array(z.unknown()).refine((input) => input.includes("text")) }),
});

function parseOpenRouterModel(candidate: unknown): ModelCatalogEntry | undefined {
  const model = openRouterModel.safeParse(candidate);
  if (!model.success) return undefined;
  const { id, name, supported_parameters: params } = model.data;
  const entry = { id, name, provider: "openrouter" };
  const limits = openRouterLimits.safeParse(candidate);
  if (!limits.success || limits.data.top_provider.max_completion_tokens > limits.data.context_length)
    return resolveModel(id)?.provider === "openrouter" ? entry : undefined;
  const { context_length, top_provider, pricing, architecture } = limits.data;
  const registered = registerOpenRouterCatalogModel({
    id,
    name,
    contextWindow: context_length,
    maxTokens: top_provider.max_completion_tokens,
    input: architecture.input_modalities.includes("image") ? ["text", "image"] : ["text"],
    reasoning: ["reasoning", "include_reasoning", "reasoning_effort"].some((param) => params.includes(param)),
    cost: { input: pricing.prompt, output: pricing.completion },
  });
  return registered ? entry : undefined;
}

async function fetchOpenRouterModels(fetcher: typeof fetch): Promise<ModelCatalogEntry[]> {
  const response = await fetcher(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`OpenRouter catalog returned ${response.status}`);
  const body = JSON.parse(
    await readBoundedText(response, MAX_CATALOG_BYTES, () => new Error("OpenRouter catalog is too large")),
  ) as { data?: unknown };
  if (!Array.isArray(body.data)) throw new Error("OpenRouter catalog is invalid");
  return body.data.flatMap((candidate) => {
    const model = parseOpenRouterModel(candidate);
    return model ? [model] : [];
  });
}

function openRouterModels(fetcher: typeof fetch): Promise<ModelCatalogEntry[]> {
  const entry = cache.get(fetcher) ?? { expiresAt: 0 };
  cache.set(fetcher, entry);
  if (entry.expiresAt > Date.now()) return Promise.resolve(entry.dynamic ?? []);
  entry.inFlight ??= fetchOpenRouterModels(fetcher)
    .then((dynamic) => {
      entry.dynamic = dynamic;
      entry.expiresAt = Date.now() + CACHE_TTL_MS;
      return dynamic;
    })
    .catch(() => {
      entry.expiresAt = Date.now() + FAILURE_TTL_MS;
      return entry.dynamic ?? [];
    })
    .finally(() => {
      delete entry.inFlight;
    });
  return entry.inFlight;
}

export async function selectableModelCatalog(fetcher: typeof fetch = fetch): Promise<ModelCatalogEntry[]> {
  return builtInModelCatalog(await openRouterModels(fetcher));
}

export function selectableCatalog(catalog: readonly ModelCatalogEntry[]): ModelCatalogEntry[] {
  return catalog.filter((model) => modelSupported(model.id));
}

export function cachedModelCatalog(fetcher: typeof fetch = fetch): {
  models: ModelCatalogEntry[];
  refreshing: boolean;
} {
  void openRouterModels(fetcher);
  const entry = cache.get(fetcher);
  return { models: builtInModelCatalog(entry?.dynamic ?? []), refreshing: !!entry?.inFlight };
}
