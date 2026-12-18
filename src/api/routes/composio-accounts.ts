import { LRUCache } from "lru-cache";
import { personIds } from "../../directory/person.ts";
import { scopeId } from "../../types.ts";
import { reportFailure } from "../../util/errors.ts";
import { activeOwnedAccount, maskedError, nullIfNotFound, ownedAccount, request } from "./composio.ts";
import { audit, isObj } from "./shared.ts";
import { tenantOf, type ApiCtx } from "./route.ts";

type Scopes = { scopes: string[]; updatedAt: number };
const NO_SCOPES: Scopes = { scopes: [], updatedAt: Number.NaN };
const scopeCache = new LRUCache<string, Promise<Scopes>>({ ttl: 5 * 60_000, ttlAutopurge: true });

function scopesOf(
  ctx: ApiCtx,
  key: string,
  path: "auth_configs" | "connected_accounts",
  id: string,
  listed: (body: Record<string, unknown>) => unknown,
): Promise<Scopes> {
  const cacheKey = JSON.stringify([tenantOf(ctx).id, id]);
  const cached = scopeCache.get(cacheKey);
  if (cached) return cached;
  const found = request(ctx, key, `/${path}/${encodeURIComponent(id)}`)
    .then((body) => {
      const scopes = listed(body);
      return {
        scopes: Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [],
        updatedAt: Date.parse(String(body.last_updated_at)),
      };
    })
    .catch((error: unknown) => {
      scopeCache.delete(cacheKey);
      reportFailure(`composio: ${path} scopes`, maskedError(key, error), id);
      return NO_SCOPES;
    });
  scopeCache.set(cacheKey, found);
  return found;
}

const IDENTITY_SCOPES = new Set(["openid", "profile", "email", "address", "phone", "offline_access"]);

function scopeName(scope: string): string {
  const name = (scope.slice(scope.lastIndexOf("/") + 1) || scope).toLowerCase();
  return name.startsWith("userinfo.") ? name.slice("userinfo.".length) : name;
}

function grantedScopes(account: Record<string, unknown>): string[] {
  const granted = isObj(account.state) && isObj(account.state.val) ? account.state.val.scope : undefined;
  return typeof granted === "string" ? granted.replaceAll(",", " ").split(" ").filter(Boolean) : [];
}

export async function missingScopes(
  ctx: ApiCtx,
  key: string,
  accountId: string,
  account: Record<string, unknown>,
): Promise<string[] | null> {
  const configId = isObj(account.auth_config) ? account.auth_config.id : undefined;
  if (typeof configId !== "string" || !/^ac_[a-zA-Z0-9_-]+$/.test(configId)) return null;
  const config = await scopesOf(ctx, key, "auth_configs", configId, (body) =>
    isObj(body.credentials) ? body.credentials.scopes : undefined,
  );
  if (config === NO_SCOPES) return null;
  if (!config.scopes.length) return [];
  const granted = grantedScopes(account);
  const held =
    granted.length || config.updatedAt <= Date.parse(String(account.created_at))
      ? granted
      : (await scopesOf(ctx, key, "connected_accounts", accountId, (body) => body.requested_scopes)).scopes;
  if (!held.length) return [];
  const names = new Set(held.map(scopeName));
  return config.scopes.filter((scope) => !names.has(scopeName(scope)) && !IDENTITY_SCOPES.has(scopeName(scope)));
}

export async function retire(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  accountId: string,
  toolkit: string,
): Promise<void> {
  await request(ctx, access.key, `/connected_accounts/${encodeURIComponent(accountId)}`, undefined, 20_000, "DELETE");
  for (const id of personIds(access.principal))
    if ((await ctx.deps.slackAccounts.get(id))?.accountId === accountId) await ctx.deps.slackAccounts.delete(id);
  audit(ctx, {
    principalId: access.principal,
    action: "composio.disconnected",
    resource: `${toolkit}/${accountId}`,
    scopeLabel: ctx.capability?.scopeId ?? scopeId("personal", access.principal),
  });
}

export interface ComposioReturn {
  url: string | null;
  toolkit: string;
  expiresAt: number;
  wake?: { principal: string; accountId: string; sessionId: string | null };
  replaces?: string;
}

export async function settleComposioLink(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  saved: ComposioReturn | null,
  listed?: { account: Record<string, unknown>; toolkit: string },
): Promise<string | null> {
  if (!saved?.wake) return null;
  const { accountId } = saved.wake;
  if (!saved.replaces) {
    ctx.deps.connectionWake({
      principal: saved.wake.principal,
      connector: saved.toolkit,
      linkId: `composio:${accountId}`,
      sessionId: saved.wake.sessionId,
    });
    return null;
  }
  const replaced = saved.replaces;
  if (replaced === accountId) return null;
  try {
    const fresh = listed ?? (await activeOwnedAccount(ctx, access, accountId));
    if (
      fresh?.toolkit !== saved.toolkit ||
      (await missingScopes(ctx, access.key, accountId, fresh.account))?.length !== 0
    )
      return null;
    const old = await ownedAccount(ctx, access, replaced).catch(nullIfNotFound(access.key, `account ${replaced}`));
    if (old?.toolkit !== saved.toolkit) return null;
    await retire(ctx, access, replaced, old.toolkit);
    return replaced;
  } catch (error) {
    reportFailure("composio: retire replaced account", maskedError(access.key, error), replaced);
    return null;
  }
}

export async function settleConfirmedLinks(
  ctx: ApiCtx,
  access: { key?: string | null; principal: string },
  accounts: ReadonlyArray<{ id: string; user_id?: unknown; toolkit: { slug: string } }>,
): Promise<Set<string>> {
  const retired = new Set<string>();
  const { key } = access;
  if (!key || !accounts.length) return retired;
  const keyOf = (account: { id: string; user_id?: unknown }) => `${String(account.user_id)}:${account.id}`;
  try {
    for (const pending of await ctx.deps.composioReturns.getMany(accounts.map(keyOf))) {
      const account = accounts.find((item) => item.id === pending.wake?.accountId);
      if (!account) continue;
      const saved = await ctx.deps.composioReturns.take(keyOf(account));
      const id = await settleComposioLink(ctx, { key, principal: access.principal }, saved, {
        account,
        toolkit: account.toolkit.slug,
      });
      if (id) retired.add(id);
    }
  } catch (error) {
    reportFailure("composio: connection wake", error);
  }
  return retired;
}
