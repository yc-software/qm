import type { Api, Model } from "@earendil-works/pi-ai";
import { resolveModel } from "../../src/model/pi-models.ts";

export interface Gateway {
  url: string;
  token: string;
}

export function gatewayFromEnv(): Gateway {
  const url = process.env.MODEL_GATEWAY_URL;
  const token = process.env.MODEL_GATEWAY_TOKEN;
  if (!url || !token)
    throw new Error(
      "MODEL_GATEWAY_URL and MODEL_GATEWAY_TOKEN must be set (every QM sandbox has them; GET $MODEL_GATEWAY_URL/v1/models lists model ids)",
    );
  return { url: url.endsWith("/") ? url.slice(0, -1) : url, token };
}

const OPENAI_COMPATIBLE: Model<Api>["compat"] = {
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsStrictMode: false,
  maxTokensField: "max_tokens",
};

export function gatewayModel(id: string, gateway: Gateway): Model<Api> {
  const known = resolveModel(id, false);
  if (known?.api === "anthropic-messages") return { ...known, baseUrl: gateway.url };
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "openai",
    baseUrl: `${gateway.url}/v1`,
    reasoning: known?.reasoning ?? false,
    input: ["text"],
    cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: known?.contextWindow ?? 200_000,
    maxTokens: Math.min(known?.maxTokens ?? 16_000, 32_000),
    compat: OPENAI_COMPATIBLE,
  } as Model<Api>;
}
