import { validateHeaderValue } from "node:http";
import {
  CUSTOM_PROVIDER_PROTOCOLS,
  customProviderEndpoint,
  type CustomProviderSpec,
  type CustomProviderProtocol,
} from "../../../model/custom-providers.ts";
import { sendJson } from "../../http.ts";
import type { ApiCtx } from "../route.ts";
import { audit, authorizeAdmin, orgScope } from "../shared.ts";
import { actionApproved } from "../../action-approval.ts";
import { trimTrailingSlashes } from "../../../util/text.ts";
import { publicFetch } from "../../../util/network.ts";
import { errMessage } from "../../../util/errors.ts";
import { discoverOllamaModels } from "../../../model/ollama.ts";

async function actor(ctx: ApiCtx) {
  const scope = orgScope(ctx.deps);
  return authorizeAdmin(ctx, scope);
}

async function validateKey(
  ctx: ApiCtx,
  protocol: CustomProviderProtocol,
  baseUrl: string,
  apiKey: string,
): Promise<boolean> {
  const url =
    protocol === "anthropic" ? `${baseUrl}/v1/models` : `${customProviderEndpoint({ protocol, baseUrl })}/models`;
  const headers: Record<string, string> =
    protocol === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${apiKey}` };
  const response = await (ctx.deps.modelCredentialFetch ?? publicFetch)(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  return response.ok;
}

export async function getCustomProviders(ctx: ApiCtx): Promise<void> {
  const authorized = await actor(ctx);
  if (!authorized) return;
  audit(ctx, {
    principalId: authorized.id,
    action: "custom-providers.read",
    resource: "custom-providers",
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, { providers: await ctx.deps.customProviders.statuses() });
}

export async function putCustomProvider(ctx: ApiCtx): Promise<void> {
  const authorized = await actor(ctx);
  if (!authorized) return;
  const id = ctx.params.provider;
  if (!id) return sendJson(ctx.res, 404, { error: "not_found" });
  const body = ctx.body as {
    name?: unknown;
    protocol?: unknown;
    baseUrl?: unknown;
    models?: unknown;
    apiKey?: unknown;
    validate?: unknown;
  };
  if (typeof body.name !== "string" || typeof body.protocol !== "string" || typeof body.baseUrl !== "string") {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "name, protocol, and baseUrl are required" });
  }
  if (!(CUSTOM_PROVIDER_PROTOCOLS as readonly string[]).includes(body.protocol)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: `protocol must be one of ${CUSTOM_PROVIDER_PROTOCOLS.join(", ")}`,
    });
  }
  const spec: CustomProviderSpec = {
    id,
    name: body.name,
    protocol: body.protocol as CustomProviderProtocol,
    baseUrl: trimTrailingSlashes(body.baseUrl.trim()),
    models: Array.isArray(body.models) ? (body.models as CustomProviderSpec["models"]) : [],
  };
  const apiKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : undefined;
  const card = {
    summary: `Register or change the model provider ${id} at ${spec.baseUrl}`,
    shownBody: { ...body, apiKey: apiKey && "(set)" },
  };
  if (!(await actionApproved(ctx, card))) return;
  const shouldValidate = body.validate !== false && apiKey !== undefined;
  try {
    if (apiKey !== undefined) validateHeaderValue("apiKey", apiKey);
    if (shouldValidate && !(await validateKey(ctx, spec.protocol, spec.baseUrl, apiKey!))) {
      return sendJson(ctx.res, 400, {
        error: "invalid_api_key",
        message: `${spec.baseUrl} rejected this API key (pass "validate": false to skip for endpoints without a models listing)`,
      });
    }
    if (spec.protocol === "ollama" && spec.models.length === 0) {
      spec.models = await discoverOllamaModels(spec.baseUrl, apiKey, ctx.deps.modelCredentialFetch ?? publicFetch);
      if (spec.models.length === 0) {
        return sendJson(ctx.res, 400, {
          error: "no_models",
          message: `${spec.baseUrl} has no models that support tool calls; pull one with \`ollama pull\` and save again`,
        });
      }
    }
    await ctx.deps.customProviders.upsert(spec, apiKey, authorized.id);
  } catch (e) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: errMessage(e) });
  }
  await ctx.deps.refreshCustomProviders();
  audit(ctx, {
    principalId: authorized.id,
    action: "custom-providers.update",
    resource: id,
    scopeLabel: orgScope(ctx.deps),
  });
  const status = (await ctx.deps.customProviders.statuses()).find((item) => item.id === id);
  return sendJson(ctx.res, 200, { ok: true, status });
}

export async function deleteCustomProvider(ctx: ApiCtx): Promise<void> {
  const authorized = await actor(ctx);
  if (!authorized) return;
  const id = ctx.params.provider;
  if (!id) return sendJson(ctx.res, 404, { error: "not_found" });
  const removed = await ctx.deps.customProviders.delete(id, authorized.id);
  if (!removed) return sendJson(ctx.res, 404, { error: "not_found" });
  await ctx.deps.refreshCustomProviders();
  audit(ctx, {
    principalId: authorized.id,
    action: "custom-providers.delete",
    resource: id,
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, { ok: true });
}
