import { isModelProvider, providerBaseUrl, type ModelProvider } from "../../../model/provider-endpoints.ts";
import { cachedModelCatalog, selectableModelCatalog } from "../../../model/model-catalog.ts";
import { sendJson } from "../../http.ts";
import { reportFailure } from "../../../util/errors.ts";
import type { ApiCtx } from "../route.ts";
import { audit, requireOrgAdmin, orgScope } from "../shared.ts";
import { moveGatewayDefaultsToProvider } from "../../../model/own-provider-defaults.ts";
import type { ScopeId } from "../../../types.ts";

export const VALIDATION_REQUESTS: Record<
  ModelProvider,
  { baseUrl: string; path: string; headers: (apiKey: string) => Record<string, string> }
> = {
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    path: "/v1/models",
    headers: (apiKey) => ({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" }),
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    path: "/models",
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    path: "/key",
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  },
};

function validationUrl(provider: ModelProvider): string {
  const request = VALIDATION_REQUESTS[provider];
  return `${providerBaseUrl(provider) ?? request.baseUrl}${request.path}`;
}

export async function providerKeyRejection(
  ctx: ApiCtx,
  provider: ModelProvider,
  apiKey: string,
): Promise<{ status: number; body: { error: string; message: string } } | null> {
  try {
    const response = await (ctx.deps.modelCredentialFetch ?? fetch)(validationUrl(provider), {
      headers: VALIDATION_REQUESTS[provider].headers(apiKey),
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) return null;
    if (response.status === 401 || response.status === 403)
      return { status: 400, body: { error: "invalid_api_key", message: `${provider} rejected this API key` } };
    throw new Error(`key validation returned HTTP ${response.status}`);
  } catch (e) {
    reportFailure("model-providers.validate-key", e, provider);
    return {
      status: 502,
      body: { error: "key_validation_failed", message: `${provider} could not validate this API key` },
    };
  }
}

export async function getModelProviders(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  await ctx.deps.refreshModels();
  audit(ctx, {
    principalId: authorized.id,
    action: "model-providers.read",
    resource: "model-providers",
    scopeLabel: orgScope(ctx.deps),
  });
  const cached =
    ctx.url.searchParams.get("catalog") === "cached" ? cachedModelCatalog(ctx.deps.modelCredentialFetch) : undefined;
  const [providers, models] = await Promise.all([
    ctx.deps.modelCredentials.statuses(),
    cached?.models ?? selectableModelCatalog(ctx.deps.modelCredentialFetch),
  ]);
  return sendJson(ctx.res, 200, {
    providers,
    models,
    ...(cached?.refreshing ? { modelCatalogRefreshing: true } : {}),
    ...(ctx.deps.companySubscriptionAuth ? { subscriptionAuth: { provider: ctx.deps.companySubscriptionAuth } } : {}),
  });
}

export async function putModelProvider(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  const provider = ctx.params.provider;
  if (!isModelProvider(provider)) return sendJson(ctx.res, 404, { error: "not_found" });
  const { apiKey, share } = ctx.body as { apiKey?: unknown; share?: unknown };
  if (share === true) {
    if (provider === "openrouter" || !(await ctx.deps.userModelCredentials.get(authorized.id, provider)))
      return sendJson(ctx.res, 409, { error: "not_connected", message: "Connect this AI account first." });
    const current = (await ctx.deps.modelCredentials.statuses()).find((s) => s.provider === provider);
    if (current?.configured && !current.sharedBy)
      return sendJson(ctx.res, 409, {
        error: "key_exists",
        message: `This workspace already has its own ${provider} key. Remove it in Onboarding to share your account instead.`,
      });
    await ctx.deps.modelCredentials.share(provider, authorized.id);
  } else {
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      return sendJson(ctx.res, 400, { error: "bad_request", message: "API key is required" });
    }
    const rejection = await providerKeyRejection(ctx, provider, apiKey.trim());
    if (rejection) return sendJson(ctx.res, rejection.status, rejection.body);
    await ctx.deps.modelCredentials.set(provider, apiKey.trim(), authorized.id);
  }
  const moved = ctx.deps.modelRoutes.gateway
    ? await moveGatewayDefaultsToProvider(
        ctx.deps.config,
        ctx.deps.modelRoutes,
        provider,
        orgScope(ctx.deps) as ScopeId,
      )
    : [];
  audit(ctx, {
    principalId: authorized.id,
    action: share === true ? "model-providers.share" : "model-providers.update",
    resource: provider,
    scopeLabel: orgScope(ctx.deps),
    ...(moved.length ? { detail: moved.map((m) => `${m.setting}: ${m.from} -> ${m.to}`).join("; ") } : {}),
  });
  const status = (await ctx.deps.modelCredentials.statuses()).find((item) => item.provider === provider);
  return sendJson(ctx.res, 200, { ok: true, status, moved });
}

export async function deleteModelProvider(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  const provider = ctx.params.provider;
  if (!isModelProvider(provider)) return sendJson(ctx.res, 404, { error: "not_found" });
  await ctx.deps.modelCredentials.delete(provider, authorized.id);
  audit(ctx, {
    principalId: authorized.id,
    action: "model-providers.delete",
    resource: provider,
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, { ok: true });
}
