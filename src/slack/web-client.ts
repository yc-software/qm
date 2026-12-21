import { ErrorCode, WebClient, type WebAPIPlatformError, type WebClientOptions } from "@slack/web-api";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import type { Tenant } from "../tenants/context.ts";
import { errMessage } from "../util/errors.ts";

export type SlackWebClientFactory = (token: string, options: WebClientOptions) => Pick<WebClient, "apiCall">;

export const SLACK_CLIENT_OPTIONS = {
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
  attachOriginalToWebAPIRequestError: false,
} as const;

export function slackWebClientFactory(slackApiUrl: string): SlackWebClientFactory {
  return (token, options) => new WebClient(token, { ...options, slackApiUrl });
}

export function slackWebClient(
  token: string,
  factory: SlackWebClientFactory = (token, options) => new WebClient(token, options),
  timeout = 20_000,
) {
  return factory(token, { ...SLACK_CLIENT_OPTIONS, timeout });
}

export async function slackApiCall<T = Record<string, unknown>>(
  token: string,
  method: string,
  payload?: Record<string, unknown>,
  factory?: SlackWebClientFactory,
): Promise<T> {
  const client = slackWebClient(token, factory);
  try {
    return (await client.apiCall(method, payload)) as T;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === ErrorCode.PlatformError)
      return (error as WebAPIPlatformError).data as T;
    const sanitized = new Error(createExactSecretValueMasker([token])(redactSecrets(errMessage(error))));
    if (error instanceof Error && "code" in error && typeof error.code === "string")
      (sanitized as Error & { code?: string }).code = error.code;
    throw sanitized;
  }
}

export interface WorkspaceSlackDeps {
  slackInstallation: {
    get(): Promise<{ botToken?: string } | null>;
    status(): Promise<{ configured: boolean; managed: boolean }>;
  };
  slackEnvBotToken?: string;
  slackEnvTenant?: string;
}

export function envSlackEligible(deps: { slackEnvTenant?: string }, tenant?: Tenant | string): boolean {
  const id = typeof tenant === "string" ? tenant : tenant?.id;
  return Boolean(deps.slackEnvTenant && id && deps.slackEnvTenant === id);
}

export interface SlackWorkspaceSource {
  tenant: Tenant;
  envBotToken?: string;
}

export function slackWorkspaceSource(
  deps: Pick<WorkspaceSlackDeps, "slackEnvTenant" | "slackEnvBotToken">,
  tenant: Tenant,
): SlackWorkspaceSource {
  return {
    tenant,
    ...(envSlackEligible(deps, tenant) && deps.slackEnvBotToken ? { envBotToken: deps.slackEnvBotToken } : {}),
  };
}

export function workspaceFallbackToken(managed: boolean, envToken?: string): string {
  return managed ? "" : (envToken ?? "");
}

export async function workspaceSlackBotToken(deps: WorkspaceSlackDeps, tenant?: Tenant | string): Promise<string> {
  const installation = await deps.slackInstallation.get();
  const envToken = envSlackEligible(deps, tenant) ? deps.slackEnvBotToken : undefined;
  if (installation?.botToken || !envToken) return installation?.botToken ?? "";
  return workspaceFallbackToken((await deps.slackInstallation.status()).managed, envToken);
}

export async function workspaceSlackConfigured(deps: WorkspaceSlackDeps, tenant?: Tenant | string): Promise<boolean> {
  const status = await deps.slackInstallation.status();
  return (
    status.configured ||
    Boolean(workspaceFallbackToken(status.managed, deps.slackEnvBotToken) && envSlackEligible(deps, tenant))
  );
}
