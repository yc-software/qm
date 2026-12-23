import { isModelProvider, providerBaseUrl, type ModelProvider } from "../../../model/provider-endpoints.ts";
import { cachedModelCatalog, selectableModelCatalog } from "../../../model/model-catalog.ts";
import { sendJson } from "../../http.ts";
import { reportFailure } from "../../../util/errors.ts";
import type { ApiCtx } from "../route.ts";
import { audit, requireOrgAdmin, orgScope } from "../shared.ts";
import { moveGatewayDefaultsToProvider } from "../../../model/own-provider-defaults.ts";
import type { ScopeId } from "../../../types.ts";
import { loadPersonalModelAuth } from "../../../core/individual-auth-routing.ts";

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

async function shareSubscription(ctx: ApiCtx, provider: ModelProvider, principal: string): Promise<boolean> {
  const auth =
    provider === "openrouter"
      ? undefined
      : await loadPersonalModelAuth(ctx.deps.userModelCredentials, principal, provider, undefined);
  if (auth?.subscription !== provider) {
    sendJson(ctx.res, 409, {
      error: "not_connected",
      message: "Sign in with your Claude or ChatGPT subscription first.",
    });
    return false;
  }
  await ctx.deps.modelCredentials.share(provider, principal);
  return true;
}

async function saveApiKey(ctx: ApiCtx, provider: ModelProvider, principal: string): Promise<boolean> {
  const apiKey = (ctx.body as { apiKey?: unknown }).apiKey;
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "API key is required" });
    return false;
  }
  const rejection = await providerKeyRejection(ctx, provider, apiKey.trim());
  if (rejection) {
    sendJson(ctx.res, rejection.status, rejection.body);
    return false;
  }
  await ctx.deps.modelCredentials.set(provider, apiKey.trim(), principal);
  return true;
}

export async function putModelProvider(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  const provider = ctx.params.provider;
  if (!isModelProvider(provider)) return sendJson(ctx.res, 404, { error: "not_found" });
  const share = (ctx.body as { share?: unknown }).share === true;
  const current = (await ctx.deps.modelCredentials.statuses()).find((s) => s.provider === provider);
  if (!(await (share ? shareSubscription : saveApiKey)(ctx, provider, authorized.id))) return;
  const moved = ctx.deps.modelRoutes.gateway
    ? await moveGatewayDefaultsToProvider(
        ctx.deps.config,
        ctx.deps.modelRoutes,
        provider,
        orgScope(ctx.deps) as ScopeId,
      )
    : [];
  let replaced = "";
  if (current?.configured && current.source === "admin")
    replaced = current.sharedBy ? `replaced the account shared by ${current.sharedBy}` : "replaced the existing key";
  const detail = [replaced, ...moved.map((m) => `${m.setting}: ${m.from} -> ${m.to}`)].filter(Boolean).join("; ");
  audit(ctx, {
    principalId: authorized.id,
    action: share ? "model-providers.share" : "model-providers.update",
    resource: provider,
    scopeLabel: orgScope(ctx.deps),
    ...(detail ? { detail } : {}),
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
