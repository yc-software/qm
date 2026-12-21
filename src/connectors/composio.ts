import { createHash } from "node:crypto";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { parseRef } from "../acl/resource-ref.ts";
import { tenantOf, type ApiCtx } from "../api/routes/route.ts";
import { orgId } from "../config.ts";
import { COMPOSIO_ENV_KEY, isBackendCredential, isUsableComposioKey } from "../credentials/keychain.ts";
import { personIds } from "../directory/person.ts";
import { entitledOrgWide, entitledScopes } from "../resolution/context-filter.ts";
import { MaskedExecutionError, createExactSecretValueMasker } from "../security/secret-masking.ts";
import { externalOrgId } from "../tenants/external-org.ts";
import { scopeId } from "../types.ts";
import { errMessage, httpFailure, swallow } from "../util/errors.ts";

export const ACCOUNT_ID = /^ca_[a-zA-Z0-9_-]+$/;
export const EXECUTE_TIMEOUT_MS = 90_000;

export function composioUserId(org: string, principal: string): string {
  return `qm_${createHash("sha256")
    .update(JSON.stringify([org, principal]))
    .digest("hex")}`;
}

export function composioUserIds(principal: string): string[] {
  return [...new Set(personIds(principal).map((id) => composioUserId(externalOrgId(), id)))];
}

export type ConnectionContext = Pick<ApiCtx, "tenant" | "capability"> & {
  deps: Pick<ApiCtx["deps"], "keychain" | "identity" | "acl" | "serviceCreds" | "composioFetch" | "auditLog">;
};

export async function connectionKey(ctx: ConnectionContext, principal: string) {
  const personal = scopeId("personal", principal);
  const own = (await ctx.deps.keychain?.listByOwner(principal)) ?? [];
  const candidates = own.filter(
    (c) => c.kind === "env" && isBackendCredential(c) && (!c.expiresAt || c.expiresAt > Date.now()),
  );
  if (candidates.length > 1) {
    return {
      status: 409,
      error: "ambiguous_credential",
      message: "Choose a single Composio credential in your keychain.",
    };
  }
  if (candidates.length === 1) {
    const key = await ctx.deps.keychain!.composioKey(principal, candidates[0]!.id);
    return key || { status: 503, error: "credential_unavailable" };
  }
  const org = scopeId("org", orgId());
  const identity = ctx.deps.identity.classify(principal);
  const audience = ctx.capability && ctx.capability.scopeId !== personal ? ctx.capability.keychainMembers : [identity];
  if (!audience?.length || audience.some((member) => member.type !== "internal")) {
    return { status: 403, error: "unknown_audience" };
  }
  const grants = await ctx.deps.acl.grantsOfKind(
    tenantOf(ctx),
    "service-cred",
    audience,
    ctx.capability?.scopeId ?? personal,
    org,
    entitledScopes(false),
  );
  const allowed = new Set(grants.map((g) => parseRef(g.ref).id));
  const orgWide = entitledOrgWide(audience, ctx.capability?.scopeId ?? personal, org);
  const records = (await ctx.deps.serviceCreds.listServiceCredentials(org)).filter(
    (c) => isUsableComposioKey(c) && (allowed.has(c.slug) || (orgWide && c.source === "deployment")),
  );
  if (!records.length) return null;
  if (records.length !== 1) return { status: 409, error: "composio_unavailable" };
  const record = await ctx.deps.serviceCreds.getServiceCredentialSecret(org, records[0]!.slug);
  if (!record?.enabled || record.delivery !== "env" || record.envKey !== COMPOSIO_ENV_KEY || !record.secret) {
    return { status: 403, error: "composio_unavailable" };
  }
  return record.secret;
}

export class ComposioHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export interface ComposioAccountRecord {
  id?: unknown;
  user_id?: unknown;
  status?: unknown;
  is_disabled?: unknown;
  toolkit?: { slug?: unknown };
  state?: { val?: { displayName?: unknown } };
}

export function accountLabel(item: ComposioAccountRecord): { displayName?: string } {
  const name = item.state?.val?.displayName;
  return typeof name === "string" && name ? { displayName: name } : {};
}

export type OwnedAccount = { id: string; user_id: string };

export function hasAccountOwner<T extends ComposioAccountRecord>(
  item: T,
  userIds: readonly string[],
): item is T & OwnedAccount {
  return typeof item.id === "string" && typeof item.user_id === "string" && userIds.includes(item.user_id);
}

export function usableAccount<T extends ComposioAccountRecord>(
  item: T | null | undefined,
  userIds: readonly string[],
): item is T & OwnedAccount & { toolkit: { slug: string } } {
  return (
    !!item &&
    hasAccountOwner(item, userIds) &&
    ACCOUNT_ID.test(item.id) &&
    item.status === "ACTIVE" &&
    item.is_disabled !== true &&
    typeof item.toolkit?.slug === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(item.toolkit.slug)
  );
}

export async function request(
  ctx: ConnectionContext,
  key: string,
  path: string,
  body?: unknown,
  timeoutMs = 20_000,
  method = body ? "POST" : "GET",
): Promise<Record<string, unknown>> {
  const response = await (ctx.deps.composioFetch ?? fetch)(`https://backend.composio.dev/api/v3.1${path}`, {
    method,
    headers: { "x-api-key": key, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new ComposioHttpError(response.status, `Composio request failed: ${await httpFailure(response)}`);
  return (await response.json()) as Record<string, unknown>;
}

export function maskedError(key: string, error: unknown): Error {
  const mask = createExactSecretValueMasker([key]);
  const scrub = (text: string) => mask(redactSecrets(text));
  const cause = new MaskedExecutionError(error, scrub, scrub(errMessage(error)));
  return error instanceof ComposioHttpError ? new ComposioHttpError(error.status, cause.message, { cause }) : cause;
}

export function nullIfNotFound(key: string, lookup: string): (error: unknown) => null {
  return (error) => {
    if (!(error instanceof ComposioHttpError) || error.status !== 404) throw error;
    swallow(`composio: ${lookup} not found`, maskedError(key, error));
    return null;
  };
}

export async function ownedAccount(
  ctx: ConnectionContext,
  access: { key: string; principal: string },
  accountId: string,
) {
  const account = await request(ctx, access.key, `/connected_accounts/${encodeURIComponent(accountId)}`);
  const toolkit = (account.toolkit as { slug?: string } | undefined)?.slug;
  return account.id === accountId &&
    hasAccountOwner(account, composioUserIds(access.principal)) &&
    toolkit &&
    toolkit !== "composio"
    ? { account, toolkit }
    : null;
}

export async function activeOwnedAccount(
  ctx: ConnectionContext,
  access: { key: string; principal: string },
  accountId: string,
) {
  const owned = await ownedAccount(ctx, access, accountId).catch(nullIfNotFound(access.key, `account ${accountId}`));
  return owned && owned.account.status === "ACTIVE" && owned.account.is_disabled !== true ? owned : null;
}
