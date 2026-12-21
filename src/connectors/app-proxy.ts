import {
  ACCOUNT_ID,
  type ComposioAccountRecord,
  EXECUTE_TIMEOUT_MS,
  composioUserIds,
  connectionKey,
  maskedError,
  type ConnectionContext,
  activeOwnedAccount,
  type OwnedAccount,
  request,
  usableAccount,
} from "./composio.ts";
import { activePrincipal, audit } from "../api/routes/shared.ts";
import type { Tenant } from "../tenants/context.ts";
import { personalScope } from "../types.ts";
import { APP_CONNECTION_ROUTES } from "./app-connection-routes.ts";

export function proxyUrl(input: unknown) {
  if (typeof input !== "string" || !URL.canParse(input)) return null;
  const url = new URL(input);
  return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash ? url : null;
}

export function toolkitsFor(url: URL): string[] {
  return Object.entries(APP_CONNECTION_ROUTES)
    .filter(([, routes]) =>
      routes.some(([host, prefix]) => url.hostname === host && url.pathname.startsWith(prefix ?? "/")),
    )
    .map(([toolkit]) => toolkit);
}

export interface ProxyInput {
  url: URL;
  method: string;
  headers: Array<{ name: string; value: string }>;
  body: unknown;
  bodyBase64?: string;
  accountId?: string;
}

export async function matchingAccounts(
  ctx: ConnectionContext,
  access: { key: string; principal: string },
  toolkits: string[],
  cursor?: string,
) {
  const userIds = composioUserIds(access.principal);
  const query = new URLSearchParams({
    user_ids: userIds.join(","),
    toolkit_slugs: toolkits.join(","),
    statuses: "ACTIVE",
    limit: "100",
  });
  if (cursor) query.set("cursor", cursor);
  const data = await request(ctx, access.key, `/connected_accounts?${query}`);
  if (!Array.isArray(data.items)) throw new Error("Invalid accounts");
  const accounts = [];
  for (const item of data.items as Array<ComposioAccountRecord | null>)
    if (usableAccount(item, userIds) && toolkits.includes(item.toolkit.slug)) accounts.push(item);
  return { accounts, next: typeof data.next_cursor === "string" ? data.next_cursor : undefined };
}

export async function executeProxy<T>(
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

function appResponse({ status, binary_data, data, headers }: Record<string, unknown>) {
  if (typeof status !== "number" || binary_data) throw new Error("Invalid app response");
  return new Response(typeof data === "string" ? data : JSON.stringify(data), {
    status,
    headers: headers as Record<string, string>,
  });
}

export function ownerAppConnections(deps: ConnectionContext["deps"]) {
  return async (tenant: Tenant, principal: string, toolkit: string, accountId?: string) => {
    if (!(await activePrincipal(deps, principal))) throw new Error("Inactive connection owner");
    const ctx = { deps, tenant, capability: null };
    const key = await connectionKey(ctx, principal);
    if (key === null) return [];
    if (typeof key !== "string") throw new Error(key.message ?? key.error);
    const access = { key, principal };
    const fail = (error: unknown): never => {
      throw maskedError(key, error);
    };
    const bind = (account: OwnedAccount) => ({
      accountId: account.id,
      async request(endpoint: string, body: unknown) {
        const url = proxyUrl(endpoint);
        if (!url || !toolkitsFor(url).includes(toolkit)) throw new Error("Invalid app request");
        const method = body === undefined ? "GET" : "POST";
        return executeProxy(ctx, access, account, { url, method, body, headers: [] }, appResponse).catch(fail);
      },
    });
    if (accountId === undefined) {
      const all = [];
      let cursor: string | undefined;
      do {
        const { accounts, next } = await matchingAccounts(ctx, access, [toolkit], cursor).catch(fail);
        all.push(...accounts.map(bind));
        cursor = next;
      } while (cursor);
      return all;
    }
    if (!ACCOUNT_ID.test(accountId)) return [];
    const owned = await activeOwnedAccount(ctx, access, accountId).catch(fail);
    return owned?.toolkit === toolkit ? [bind(owned.account)] : [];
  };
}
