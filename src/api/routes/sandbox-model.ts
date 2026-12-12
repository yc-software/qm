import { SANDBOX_MODEL_AUD } from "../../auth/capability-token.ts";
import { formatForMime, imageFormatOf } from "../../core/image-downscale.ts";
import {
  gatewayActorId,
  gatewayKey,
  gatewayRoot,
  modelGatewayHeaders,
  type ModelGatewayTransportConfig,
} from "../../model/provider-endpoints.ts";
import { routeLabel } from "../../model/model-route.ts";
import { estimateCostUsd } from "../../ratelimit/budget.ts";
import { createExactSecretValueMasker } from "../../security/secret-masking.ts";
import { reportFailure } from "../../util/errors.ts";
import { runtimeConfigBody } from "../runtime-config.ts";
import { respondChatCompletion } from "./chat-completion-response.ts";
import { SANDBOX_MODEL_PREFIX } from "../contract.ts";
import { sendJson } from "../http.ts";
import { relayStream } from "../../../plugins/chassis/src/http.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";

const FORWARDED_HEADERS = ["accept", "content-type", "anthropic-version", "anthropic-beta"];
const UPSTREAM_REQUEST_LIMIT_BYTES = 32 * 1024 * 1024;
const SANDBOX_MODEL_AUTH = { aud: SANDBOX_MODEL_AUD, bearer: true } as const;
const INFERENCE_PATHS = ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/embeddings"] as const;

type InferencePath = (typeof INFERENCE_PATHS)[number];

function redactGatewayKey(apiKey: string): (text: string) => string {
  return createExactSecretValueMasker([apiKey, apiKey.slice(apiKey.lastIndexOf(" ") + 1)]);
}

function attributed(path: InferencePath, input: Record<string, unknown>, user: string): Record<string, unknown> {
  const { user: _user, ...rest } = input;
  if (path !== "/v1/messages") return { ...rest, user };
  const metadata =
    rest.metadata && typeof rest.metadata === "object" && !Array.isArray(rest.metadata) ? rest.metadata : {};
  return { ...rest, metadata: { ...metadata, user_id: user } };
}

function embeddedImage(node: Record<string, unknown>): { mediaType: string; data: string } | undefined {
  const source = node.source as Record<string, unknown> | undefined;
  if (node.type === "image" && source?.type === "base64")
    return { mediaType: String(source.media_type ?? ""), data: typeof source.data === "string" ? source.data : "" };
  let url: unknown;
  if (node.type === "image_url") url = (node.image_url as Record<string, unknown> | undefined)?.url;
  if (node.type === "input_image") url = node.image_url;
  if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
  const comma = url.indexOf(",");
  const header = url.slice(5, comma < 0 ? url.length : comma);
  return { mediaType: header.split(";")[0]!, data: comma < 0 ? "" : url.slice(comma + 1) };
}

function invalidImage(input: Record<string, unknown>): string | undefined {
  const pending: Array<[object, string]> = [[input, "body"]];
  const visit = (child: unknown, at: string) => {
    if (child && typeof child === "object") pending.push([child, at]);
  };
  while (pending.length) {
    const [node, at] = pending.pop()!;
    if (Array.isArray(node)) {
      node.forEach((child, i) => visit(child, `${at}[${i}]`));
      continue;
    }
    const record = node as Record<string, unknown>;
    const image = embeddedImage(record);
    if (image) {
      if (!image.data) return `the image at ${at} has no data`;
      const declared = formatForMime(image.mediaType);
      const actual = imageFormatOf(Buffer.from(image.data.slice(0, 32), "base64"));
      if (declared && actual !== declared)
        return `the image at ${at} is declared ${image.mediaType} but its bytes are ${actual ? `image/${actual}` : "not a png, jpeg, gif or webp image"}; send the image's real media type`;
      continue;
    }
    for (const [key, child] of Object.entries(record)) visit(child, `${at}.${key}`);
  }
  return undefined;
}

async function denied(ctx: ApiCtx): Promise<boolean> {
  const { capability, deps, res } = ctx;
  if (capability?.aud !== SANDBOX_MODEL_AUD) {
    sendJson(res, 403, { error: { message: "sandbox model grant required" } });
    return true;
  }
  const [posture, budget] = await Promise.all([
    deps.config.getSecurityPostureDurable(capability.scopeId),
    deps.budget?.check(tenantOf(ctx), capability.actorId),
  ]);
  if (posture === "strict") {
    sendJson(res, 403, { error: { message: "model requests are disabled in strict posture" } });
    return true;
  }
  if (budget && !budget.allowed) {
    sendJson(res, 429, { error: { message: "your model budget for this window is spent" } });
    return true;
  }
  return false;
}

function rejectQuery(ctx: ApiCtx): boolean {
  if (!ctx.url.search && !(ctx.req.url ?? "").includes("?")) return false;
  sendJson(ctx.res, 400, { error: { message: "query parameters are not supported on sandbox model endpoints" } });
  return true;
}

async function activeGateway(deps: ApiCtx["deps"]): Promise<ModelGatewayTransportConfig | undefined> {
  const gateway = deps.modelGatewayTransport?.actorKey ? deps.modelGatewayTransport : undefined;
  await gateway?.refresh?.();
  return gateway;
}

function gatewayTarget(gateway: ModelGatewayTransportConfig | undefined, modelId: string): string | undefined {
  return gateway && Object.hasOwn(gateway.models, modelId) ? gateway.models[modelId] : undefined;
}

async function listModels(ctx: ApiCtx): Promise<void> {
  if (await denied(ctx)) return;
  if (rejectQuery(ctx)) return;
  const gateway = await activeGateway(ctx.deps);
  const { modelCatalog } = await runtimeConfigBody(ctx, ctx.capability!.scopeId);
  const data: Array<{ id: string; object: "model"; owned_by: string; endpoints?: string[] }> = Object.keys(
    gateway?.models ?? {},
  ).map((id) => ({ id, object: "model", owned_by: "gateway" }));
  for (const [id, meta] of Object.entries(modelCatalog))
    if (!gatewayTarget(gateway, id))
      data.push({
        id,
        object: "model",
        owned_by: meta.billing === "org_key" ? "organization" : "gateway",
        endpoints: ["/v1/chat/completions"],
      });
  sendJson(ctx.res, 200, { object: "list", data });
}

async function complete(
  ctx: ApiCtx,
  path: InferencePath,
  modelId: string,
  input: Record<string, unknown>,
): Promise<void> {
  const { deps, res, capability } = ctx;
  const error = (message: string) => ({ error: { message } });
  const route = await deps.modelRoutes.route(modelId);
  if (!deps.modelRoutes.servable(route)) return sendJson(res, 503, error(`${routeLabel(route)} has no credential`));
  if (path !== "/v1/chat/completions" || input.stream === true)
    return sendJson(
      res,
      400,
      error(`${modelId} takes only non-streamed chat completions: POST $MODEL_GATEWAY_URL/v1/chat/completions`),
    );
  const usage = await respondChatCompletion(
    ctx,
    { ...route, model: { ...route.model, input: ["text", "image"] } },
    input,
    "sandbox",
    error,
  );
  if (usage && route.billing === "org_key")
    await deps.budget
      ?.record(tenantOf(ctx), capability!.actorId, estimateCostUsd(usage.prompt_tokens))
      .catch((e: unknown) => reportFailure("sandbox model: budget record", e, capability!.actorId));
}

async function proxy(ctx: ApiCtx, path: InferencePath): Promise<void> {
  if (await denied(ctx)) return;
  if (rejectQuery(ctx)) return;
  const { deps, body, req, res, capability } = ctx;
  const input =
    body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  if (!input) return sendJson(res, 400, { error: { message: "request body must be a JSON object" } });
  const badImage = invalidImage(input);
  if (badImage) return sendJson(res, 400, { error: { message: badImage } });
  const requested =
    Object.hasOwn(input, "model") && typeof input.model === "string" && input.model.trim() ? input.model : undefined;
  if (!requested)
    return sendJson(res, 400, {
      error: {
        message: "model must be a non-empty string; GET $MODEL_GATEWAY_URL/v1/models lists the models you can use",
      },
    });
  const gateway = await activeGateway(deps);
  const target = gatewayTarget(gateway, requested);
  if (!target && deps.modelRoutes) {
    const { models } = await runtimeConfigBody(ctx, capability!.scopeId);
    if (models.includes(requested)) return complete(ctx, path, requested, input);
  }
  if (!gateway || !target)
    return sendJson(res, 400, {
      error: {
        message: `model ${JSON.stringify(requested)} is not available; GET $MODEL_GATEWAY_URL/v1/models lists the models you can use`,
      },
    });
  const payload = attributed(path, { ...input, model: target }, gatewayActorId(capability!.actorId, gateway.actorKey!));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...modelGatewayHeaders(gateway, "sandbox"),
  };
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try {
    const response = await fetch(`${gatewayRoot(gateway.url)}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "error",
    });
    const contentType = response.headers.get("content-type") ?? "application/json";
    if (!response.ok || !response.body) {
      const text = redactGatewayKey(gatewayKey(gateway))(await response.text());
      const retryAfter = response.headers.get("retry-after");
      const operatorFault = response.status === 401 || response.status === 403;
      if (operatorFault) reportFailure("sandbox model: gateway refused", new Error(`${response.status} ${path}`), text);
      res.writeHead(operatorFault ? 502 : response.status, {
        "content-type": contentType,
        ...(retryAfter ? { "retry-after": retryAfter } : {}),
      });
      return void res.end(text);
    }
    res.writeHead(response.status, { "content-type": contentType, "cache-control": "no-store" });
    relayStream(response.body, res, {
      onError: (error) => {
        if (!controller.signal.aborted) reportFailure("sandbox model: gateway stream", error, path);
      },
    });
  } catch (error) {
    if (!controller.signal.aborted) reportFailure("sandbox model: gateway request", error, path);
    if (!res.headersSent)
      sendJson(res, 502, { error: { message: "the model gateway could not complete the request" } });
    else res.destroy();
  } finally {
    res.off("close", abort);
  }
}

export const sandboxModelRoutes: Route[] = [
  {
    method: "GET",
    path: `${SANDBOX_MODEL_PREFIX}/v1/models`,
    auth: SANDBOX_MODEL_AUTH,
    handle: listModels,
  },
  ...INFERENCE_PATHS.map((path): Route => ({
    method: "POST",
    path: `${SANDBOX_MODEL_PREFIX}${path}`,
    auth: SANDBOX_MODEL_AUTH,
    maxBodyBytes: UPSTREAM_REQUEST_LIMIT_BYTES,
    handle: (ctx) => proxy(ctx, path),
  })),
];
