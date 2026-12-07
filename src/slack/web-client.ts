import { ErrorCode, WebClient, type WebAPIPlatformError, type WebClientOptions } from "@slack/web-api";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import type { Tenant } from "../tenants/context.ts";
import { errMessage } from "../util/errors.ts";

export type SlackWebClientFactory = (token: string, options: WebClientOptions) => Pick<WebClient, "apiCall">;

export function slackWebClient(
  token: string,
  factory: SlackWebClientFactory = (token, options) => new WebClient(token, options),
  timeout = 20_000,
) {
  return factory(token, {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    attachOriginalToWebAPIRequestError: false,
    timeout,
  });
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
    status?(): Promise<{ configured: boolean; managed?: boolean }>;
  };
  slackEnvBotToken?: string;
  slackEnvTenant?: string | null;
}

export function envSlackEligible(deps: { slackEnvTenant?: string | null }, tenant?: Tenant | string): boolean {
  if (deps.slackEnvTenant === undefined) return true;
  const id = typeof tenant === "string" ? tenant : tenant?.id;
  return deps.slackEnvTenant !== null && id === deps.slackEnvTenant;
}

export async function workspaceSlackBotToken(deps: WorkspaceSlackDeps, tenant?: Tenant | string): Promise<string> {
  const managed = await deps.slackInstallation.get();
  if (managed?.botToken) return managed.botToken;
  if (!deps.slackEnvBotToken || !envSlackEligible(deps, tenant)) return "";
  if (deps.slackInstallation.status && (await deps.slackInstallation.status()).managed) return "";
  return deps.slackEnvBotToken;
}

export async function workspaceSlackConfigured(deps: WorkspaceSlackDeps, tenant?: Tenant | string): Promise<boolean> {
  if (deps.slackInstallation.status) {
    const status = await deps.slackInstallation.status();
    if (status.configured) return true;
    if (status.managed) return false;
  } else if ((await deps.slackInstallation.get())?.botToken) {
    return true;
  }
  return Boolean(deps.slackEnvBotToken && envSlackEligible(deps, tenant));
}
