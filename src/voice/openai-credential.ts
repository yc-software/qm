import { GetWebIdentityTokenCommand, STSClient } from "@aws-sdk/client-sts";
import { WorkloadIdentityAuth } from "openai/auth/workload-identity-auth";
import { withAbort } from "../util/async.ts";

export type OpenAICredential = (signal: AbortSignal) => Promise<string>;

export interface OpenAIFederation {
  identityProviderId: string;
  serviceAccountId: string;
}

interface FederationDeps {
  identityToken: (audience: string, seconds: number) => Promise<string>;
  fetch: typeof fetch;
}

const OPENAI_AUDIENCE = "https://api.openai.com/v1";
const IDENTITY_TOKEN_SECONDS = 1800;
const RENEW_BEFORE_EXPIRY_SECONDS = 300;
const EXCHANGE_TIMEOUT_MS = 30_000;

export function openaiApiKey(key: string): OpenAICredential {
  return async () => key;
}

function awsIdentityToken(): FederationDeps["identityToken"] {
  let sts: STSClient | undefined;
  return async (audience, seconds) => {
    sts ??= new STSClient({});
    const { WebIdentityToken } = await sts.send(
      new GetWebIdentityTokenCommand({ Audience: [audience], SigningAlgorithm: "RS256", DurationSeconds: seconds }),
      { abortSignal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS) },
    );
    if (!WebIdentityToken) throw new Error("AWS STS returned no web identity token");
    return WebIdentityToken;
  };
}

export function openaiFederatedCredential(
  federation: OpenAIFederation,
  deps: FederationDeps = { identityToken: awsIdentityToken(), fetch },
): OpenAICredential {
  const auth = new WorkloadIdentityAuth(
    {
      ...federation,
      refreshBufferSeconds: RENEW_BEFORE_EXPIRY_SECONDS,
      provider: { tokenType: "jwt", getToken: () => deps.identityToken(OPENAI_AUDIENCE, IDENTITY_TOKEN_SECONDS) },
    },
    (url, init) => deps.fetch(url, { ...init, signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS) }),
  );
  return (signal) => withAbort(() => auth.getToken(), signal);
}
