import {
  ACCOUNT_ID,
  accountLabel,
  type ComposioAccountRecord,
  EXECUTE_TIMEOUT_MS,
  composioUserIds,
  type ConnectionContext,
  connectionKey,
  maskedError,
  credential,
  activeOwnedAccount,
  type OwnedAccount,
  request,
  sendExecutionFailure,
  usableAccount,
} from "./composio.ts";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { sendJson } from "../http.ts";
import { APP_CONNECTION_ROUTES } from "../../connectors/app-connection-routes.ts";
import { personalScope } from "../../types.ts";
import type { Tenant } from "../../tenants/context.ts";
import { createExactSecretValueMasker } from "../../security/secret-masking.ts";
import { reportFailure } from "../../util/errors.ts";
import { audit } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BLOCKED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "x-api-key",
]);
const PASSED_HEADERS = ["location", "retry-after", "etag", "content-disposition", "dropbox-api-result"];
const COMPOSIO_REQUEST_LIMIT_BYTES = 4_500_000;

function toolkitsFor(url: URL): string[] {
  return Object.entries(APP_CONNECTION_ROUTES)
    .filter(([, routes]) =>
      routes.some(([host, prefix]) => url.hostname === host && url.pathname.startsWith(prefix ?? "/")),
    )
    .map(([toolkit]) => toolkit);
}

function allowedSummary(): string {
  return Object.entries(APP_CONNECTION_ROUTES)
    .map(([toolkit, routes]) => `${toolkit}: ${routes.map(([host, prefix]) => `${host}${prefix ?? ""}`).join(", ")}`)
    .join("; ");
}

interface ProxyInput {
  url: URL;
  method: string;
  headers: Array<{ name: string; value: string }>;
  body: unknown;
  bodyBase64: string | undefined;
  accountId: string | undefined;
}

const INPUT_KEYS = ["url", "method", "query", "headers", "body", "bodyBase64", "accountId"];

export const isProxyAccount = (id: unknown): id is string => typeof id === "string" && ACCOUNT_ID.test(id);

function parse(raw: unknown): ProxyInput | string {
  const body = raw as Record<string, unknown> | null;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !INPUT_KEYS.includes(k))
  )
    return `Supply only ${INPUT_KEYS.join(", ")}.`;
  let url: URL | null = null;
  try {
    if (typeof body.url === "string") url = new URL(body.url);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash)
    return "url must be an absolute https URL without credentials, port or fragment.";
  const method = body.method ?? "GET";
  if (typeof method !== "string" || !METHODS.has(method)) return `method must be one of ${[...METHODS].join(", ")}.`;
  if (body.query !== undefined) {
    if (!body.query || typeof body.query !== "object" || Array.isArray(body.query)) return "query must be an object.";
    for (const [name, value] of Object.entries(body.query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (!["string", "number", "boolean"].includes(typeof item))
          return "query values must be strings, numbers, booleans, or lists of them.";
        url.searchParams.append(name, String(item));
      }
    }
  }
  const headers: Array<{ name: string; value: string }> = [];
  if (body.headers !== undefined) {
    if (!body.headers || typeof body.headers !== "object" || Array.isArray(body.headers))
      return "headers must be an object of strings.";
    for (const [name, value] of Object.entries(body.headers)) {
      if (typeof value !== "string") return "headers must be an object of strings.";
      if (BLOCKED_HEADERS.has(name.toLowerCase()))
        return `Do not send ${name}; the connection supplies authentication.`;
      headers.push({ name, value });
    }
  }
  if (body.body !== undefined && body.bodyBase64 !== undefined) return "Send body or bodyBase64, not both.";
  if (
    body.bodyBase64 !== undefined &&
    (typeof body.bodyBase64 !== "string" ||
      !body.bodyBase64 ||
      Buffer.from(body.bodyBase64, "base64").toString("base64") !== body.bodyBase64)
  )
    return "bodyBase64 must be standard padded base64.";
  if (body.accountId !== undefined && !isProxyAccount(body.accountId))
    return "accountId must be a connection id from /v1/composio/connections.";
  return {
    url,
    method,
    headers,
    body: body.body,
    bodyBase64: body.bodyBase64 as string | undefined,
    accountId: body.accountId,
  };
}

async function pickAccount(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  input: ProxyInput,
  toolkits: string[],
) {
  if (input.accountId) {
    const owned = await activeOwnedAccount(ctx, access, input.accountId);
    if (!owned) {
      sendJson(ctx.res, 403, { error: "connection_not_authorized" });
      return null;
    }
    if (!toolkits.includes(owned.toolkit)) {
      sendJson(ctx.res, 403, {
        error: "url_not_allowed",
        message: `A ${owned.toolkit} connection cannot call ${input.url.hostname}${input.url.pathname}.`,
      });
      return null;
    }
    return owned.account;
  }
  const userIds = composioUserIds(access.principal);
  const query = new URLSearchParams({
    user_ids: userIds.join(","),
    toolkit_slugs: toolkits.join(","),
    statuses: "ACTIVE",
    limit: "100",
  });
  const data = await request(ctx, access.key, `/connected_accounts?${query}`);
  if (!Array.isArray(data.items)) throw new Error("Invalid accounts");
  const accounts = (data.items as Array<ComposioAccountRecord | null>)
    .filter((item) => usableAccount(item, userIds))
    .filter((item) => toolkits.includes(item.toolkit.slug));
  if (accounts.length === 1) return accounts[0]!;
  if (accounts.length === 0)
    sendJson(ctx.res, 409, {
      error: "not_connected",
      toolkits,
      message: `No active ${toolkits.join(" or ")} connection. Ask the user to connect it (composio skill), then retry.`,
    });
  else
    sendJson(ctx.res, 409, {
      error: "choose_account",
      accounts: accounts.map((item) => ({ id: item.id, toolkit: item.toolkit.slug, ...accountLabel(item) })),
      message:
        "Several connected accounts match; pass one as accountId. A read can go to each in turn. For a write, use the account the person means and ask if that's unclear.",
    });
  return null;
}

async function relay(ctx: ApiCtx, accountId: string, result: Record<string, unknown>): Promise<void> {
  const status = typeof result.status === "number" && result.status >= 200 && result.status <= 599 ? result.status : 0;
  if (!status) throw new Error("Invalid proxy status");
  const upstream = Object.fromEntries(
    Object.entries((result.headers ?? {}) as Record<string, unknown>).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  const headers: Record<string, string> = { "x-composio-account": accountId };
  for (const name of PASSED_HEADERS) {
    const value = upstream[name];
    if (typeof value === "string") headers[name] = value;
  }
  const binary = result.binary_data as { url?: unknown; content_type?: unknown } | undefined;
  if (binary && typeof binary.url === "string") {
    const location = new URL(binary.url);
    if (location.protocol !== "https:" || location.username || location.password) throw new Error("Invalid file URL");
    const headersDeadline = new AbortController();
    const timer = setTimeout(
      () => headersDeadline.abort(new DOMException("File download did not start in time", "TimeoutError")),
      EXECUTE_TIMEOUT_MS,
    );
    const file = await (ctx.deps.composioFetch ?? fetch)(location.href, {
      redirect: "error",
      signal: headersDeadline.signal,
    }).finally(() => clearTimeout(timer));
    if (!file.ok || !file.body) throw new Error(`File download failed with status ${file.status}`);
    headers["content-type"] =
      typeof binary.content_type === "string" ? binary.content_type : "application/octet-stream";
    ctx.res.writeHead(status, headers);
    await pipeline(Readable.fromWeb(file.body as WebReadableStream), ctx.res);
    return;
  }
  let payload = "";
  if (typeof result.data === "string" && result.data) {
    payload = result.data;
    const type = upstream["content-type"];
    headers["content-type"] = typeof type === "string" ? type : "text/plain; charset=utf-8";
  } else if (result.data !== undefined && result.data !== null && result.data !== "") {
    payload = JSON.stringify(result.data);
    headers["content-type"] = "application/json";
  }
  ctx.res.writeHead(status, headers);
  ctx.res.end(payload);
}

async function executeProxy<T>(
  ctx: ConnectionContext,
  { key, principal }: { key: string; principal: string },
  account: OwnedAccount,
  { url, method, headers, body, bodyBase64 }: ProxyInput,
  consume: (result: Record<string, unknown>) => T,
) {
  const record = (action: string) =>
    audit(ctx, {
      action,
      principalId: principal,
      scopeLabel: ctx.capability?.scopeId ?? personalScope(principal),
      resource: `${account.id}/${method} ${url.hostname}${url.pathname}`,
    });
  const contentType = headers.find((h) => h.name.toLowerCase() === "content-type")?.value;
  const base64 = bodyBase64 ?? (typeof body === "string" ? Buffer.from(body).toString("base64") : undefined);
  const payload = {
    connected_account_id: account.id,
    user_id: account.user_id,
    endpoint: url.href,
    method,
    parameters: headers.length ? headers.map((h) => ({ ...h, type: "header" })) : undefined,
    ...(base64 === undefined ? { body } : { binary_body: { base64, content_type: contentType || undefined } }),
  };
  record("composio.proxy.started");
  try {
    const result = await consume(await request(ctx, key, "/tools/execute/proxy", payload, EXECUTE_TIMEOUT_MS));
    record("composio.proxy.completed");
    return result;
  } catch (error) {
    record("composio.proxy.failed");
    throw error;
  }
}

export async function appConnection(
  deps: ConnectionContext["deps"],
  tenant: Tenant,
  principal: string,
  accountId: string,
  toolkit: string,
) {
  const ctx = { deps, tenant, capability: null };
  const key = await connectionKey(ctx, principal);
  if (!key || !isProxyAccount(accountId)) return null;
  if (typeof key !== "string") throw new Error(key.message ?? key.error);
  const access = { key, principal };
  const fail = (error: unknown): never => {
    throw maskedError(key, error);
  };
  const owned = await activeOwnedAccount(ctx, access, accountId).catch(fail);
  if (owned?.toolkit !== toolkit) return null;
  const send = (url: string, body: unknown) => {
    const input = parse({ url, body, method: body === undefined ? "GET" : "POST" });
    if (typeof input === "string" || !toolkitsFor(input.url).includes(toolkit)) throw new Error("Invalid app request");
    return executeProxy(ctx, access, owned.account, input, ({ status, binary_data, data, headers }) => {
      if (typeof status !== "number" || binary_data) throw new Error("Invalid app response");
      return new Response(typeof data === "string" ? data : JSON.stringify(data), {
        status,
        headers: headers as Record<string, string>,
      });
    }).catch(fail);
  };
  return {
    send,
    userId: owned.account.user_id,
    request: (path: string, body?: unknown) => request(ctx, key, path, body).catch(fail),
  };
}

async function proxy(ctx: ApiCtx): Promise<void> {
  if (!ctx.capability || ctx.actor) return sendJson(ctx.res, 403, { error: "agent_capability_required" });
  const access = await credential(ctx);
  if (!access) return;
  const input = parse(ctx.body);
  if (typeof input === "string") return sendJson(ctx.res, 400, { error: "invalid_request", message: input });
  const toolkits = toolkitsFor(input.url);
  if (!toolkits.length)
    return sendJson(ctx.res, 403, {
      error: "url_not_allowed",
      message: `Raw requests only reach a connected app's own API (${allowedSummary()}). For other apps use /v1/composio/execute.`,
    });
  const mask = createExactSecretValueMasker([access.key]);
  const resource = `${input.method} ${input.url.hostname}${input.url.pathname}`;
  try {
    const account = await pickAccount(ctx, access, input, toolkits);
    if (account) await executeProxy(ctx, access, account, input, (result) => relay(ctx, account.id, result));
  } catch (error) {
    reportFailure("composio: proxy", maskedError(access.key, error), resource);
    if (ctx.res.headersSent) return void ctx.res.destroy();
    return sendExecutionFailure(ctx, error, mask, "composio_proxy_failed");
  }
}

export const composioProxyRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/composio/proxy",
    auth: "either",
    maxBodyBytes: COMPOSIO_REQUEST_LIMIT_BYTES,
    handle: proxy,
  },
];
