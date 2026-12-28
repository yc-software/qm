import { signedRequestHeaders } from "./source-auth-sign.ts";

const SIGNED_CORE_FETCH_TIMEOUT_MS = 4_000;

export function signedHeaders(
  secret: string | undefined,
  method: string,
  pathWithQuery: string,
  signatureTail = "",
): Record<string, string> {
  return signedRequestHeaders(secret, method, pathWithQuery, signatureTail, { "content-type": "application/json" });
}

export function withSourceAuthNonce(pathWithQuery: string, secret: string | undefined): string {
  if (!secret) return pathWithQuery;
  const url = new URL(pathWithQuery, "http://core.local");
  url.searchParams.set("_sourceAuthNonce", `${Date.now()}-${Math.random().toString(16).slice(2)}`);
  return `${url.pathname}${url.search}`;
}

export function signedCoreFetch(
  coreApiUrl: string,
  secret: string | undefined,
  method: "GET" | "POST",
  pathWithQuery: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const path = withSourceAuthNonce(pathWithQuery, secret);
  return fetch(`${coreApiUrl}${path}`, {
    method,
    headers: { ...signedHeaders(secret, method, path, body), ...headers },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(SIGNED_CORE_FETCH_TIMEOUT_MS),
  });
}
