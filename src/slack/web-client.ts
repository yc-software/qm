import { ErrorCode, WebClient, type WebAPIPlatformError, type WebClientOptions } from "@slack/web-api";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import { errMessage, swallowAs } from "../util/errors.ts";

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

export async function workspaceSlackBotToken(deps: {
  slackInstallation: { get(): Promise<{ botToken?: string } | null> };
  slackEnvBotToken?: string;
}): Promise<string> {
  const managed = await deps.slackInstallation.get().catch(swallowAs("slack: workspace bot token", null));
  return managed?.botToken ?? deps.slackEnvBotToken ?? "";
}
