import type { Tenant } from "../tenants/context.ts";
import { isComposioHost, KeychainError } from "../credentials/keychain.ts";
import { errMessage } from "../util/errors.ts";
import { PrivateNetworkAddressError, publicFetch } from "../util/network.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import {
  ACTOR_HEADERS,
  attestableActor,
  attestedActorHeaders,
  attestsInAudience,
  OutsideAudience,
  UNATTESTABLE_ACTOR_FIX,
} from "../directory/person.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { ScopeId } from "../types.ts";
import type { CredentialUsageSink } from "../admin/credential-usage-sink.ts";
import type { DecryptedServiceCredential, ServiceCredentialReader } from "../credentials/keychain.ts";
import { credentialInjectionError, credentialRequestHeaders } from "../credentials/credential-injection.ts";
import { autoPilotMergeCheck, type MergeTarget } from "../auto-pilot/merge-gate.ts";
import { describeMerge } from "../auto-pilot/merge-consent.ts";
import type { ReviewStore } from "../auto-pilot/review.ts";

export interface BrokerFetchResponse {
  status: number;
  contentType?: string;
  text(): Promise<string>;
}

export type BrokerFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<BrokerFetchResponse>;

export const realBrokerFetch: BrokerFetch = async (url, init) => {
  const r = await publicFetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "manual",
  });
  return {
    status: r.status,
    ...(r.headers.get("content-type") ? { contentType: r.headers.get("content-type")! } : {}),
    text: () => r.text(),
  };
};

export interface BrokerRequest {
  credential?: unknown;
  operation?: unknown;
  method?: unknown;
  url?: unknown;
  headers?: unknown;
  body?: unknown;
}

export type BrokerAudit = (e: {
  principalId: string;
  action: string;
  resource: string;
  scopeLabel: string;
  status?: string;
  detail?: string;
}) => void;

export interface BrokerResult {
  status: number;
  json: unknown;
  mergeConsent?: MergeTarget;
}

const ALLOWED_CALLER_HEADERS = new Set(["accept", "accept-language", "content-type", "user-agent"]);

const MAX_RESPONSE_BYTES = 5_000_000;

export function callerHeaders(raw: unknown): Record<string, string> {
  const caller: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string" && ALLOWED_CALLER_HEADERS.has(k.toLowerCase())) caller[k] = v;
    }
  }
  return caller;
}

export async function relayedResult(resp: BrokerFetchResponse): Promise<BrokerResult> {
  const text = await resp.text();
  const truncated = text.length > MAX_RESPONSE_BYTES;
  return {
    status: 200,
    json: {
      status: resp.status,
      ...(resp.contentType ? { contentType: resp.contentType } : {}),
      body: truncated ? text.slice(0, MAX_RESPONSE_BYTES) : text,
      ...(truncated ? { truncated: true } : {}),
    },
  };
}

export function upstreamStatus(result: BrokerResult): number {
  return (result.json as { status?: number }).status ?? result.status;
}

const GITHUB_GRAPHQL = new URL("https://api.github.com/graphql");
const ENQUEUE_PULL_REQUEST = `mutation EnqueueReviewedPullRequest($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
}`;

function queueResult(result: BrokerResult): BrokerResult {
  const upstream = upstreamStatus(result);
  if (upstream !== 200) return result;
  const relayed = result.json as { body: string };
  const reply = (status: number, body: object): BrokerResult => ({
    status: 200,
    json: { status, contentType: "application/json", body: JSON.stringify(body) },
  });
  try {
    const response = JSON.parse(relayed.body) as {
      errors?: unknown[];
      data?: { enqueuePullRequest?: { mergeQueueEntry?: { id?: unknown } } };
    } | null;
    const entryId = response?.data?.enqueuePullRequest?.mergeQueueEntry?.id;
    const errors = response?.errors;
    if (Array.isArray(errors) && errors.length > 0)
      return entryId ? reply(502, { state: "unconfirmed", errors }) : reply(422, { state: "rejected", errors });
    if (typeof entryId === "string" && entryId && (errors === undefined || Array.isArray(errors)))
      return reply(200, { state: "queued", entryId });
  } catch (err) {
    return reply(502, { state: "unconfirmed", message: `GitHub's queue response was not JSON: ${errMessage(err)}` });
  }
  return reply(502, { state: "unconfirmed", message: "GitHub did not confirm a merge queue entry." });
}

export const UPSTREAM_UNREACHABLE: BrokerResult = {
  status: 502,
  json: { error: "upstream_unreachable", message: "the credential's host could not be reached" },
};

export function brokerAuditError(err: unknown, secret: string): string {
  const trimmed = secret.trim();
  const variants = [secret, trimmed].flatMap((value) => (value ? [value, JSON.stringify(value).slice(1, -1)] : []));
  const mask = createExactSecretValueMasker(variants);
  return redactSecrets(mask(errMessage(err)));
}

function brokerHostMatches(parsed: URL, pinnedHost: string): boolean {
  const p = pinnedHost.toLowerCase();
  if (!p) return false;
  if (p.includes(":")) return parsed.host.toLowerCase() === (p.endsWith(":443") ? p.slice(0, -4) : p);
  const h = parsed.hostname.toLowerCase();
  return h === p || h.endsWith(`.${p}`);
}

function resolvesToParentSegment(pathname: string): boolean {
  let current = pathname;
  for (let depth = 0; depth < 4; depth++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded.split(/[/\\]/).some((seg) => seg === ".." || seg === ".")) return true;
    if (decoded === current) return false;
    current = decoded;
  }
  return true;
}

export function brokerPathAllowed(pathname: string, prefixes?: string[]): boolean {
  if (resolvesToParentSegment(pathname)) return false;
  const allow = prefixes && prefixes.length ? prefixes : ["/"];
  return allow.some((pre) =>
    pre.endsWith("/") ? pathname.startsWith(pre) : pathname === pre || pathname.startsWith(`${pre}/`),
  );
}

interface BrokerDenial {
  status: number;
  code: string;
  message: string;
  host: string;
}

function brokerMethodAllowed(method: string, allowedMethods?: string[]): boolean {
  const methods = (allowedMethods && allowedMethods.length ? allowedMethods : ["GET"]).map((m) => m.toUpperCase());
  return methods.includes(method.toUpperCase());
}

export function brokerRequestDenial(
  rec: DecryptedServiceCredential,
  method: string,
  parsed: URL,
  rawHeaders: unknown,
): BrokerDenial | null {
  if (
    rawHeaders &&
    typeof rawHeaders === "object" &&
    Object.keys(rawHeaders).some((key) => ACTOR_HEADERS.includes(key.toLowerCase()))
  ) {
    return {
      status: 400,
      code: "reserved_header",
      message: "actor headers are set only by the broker",
      host: rec.host,
    };
  }
  if (isComposioHost(parsed.hostname)) {
    return {
      status: 403,
      code: "backend_only",
      message: "Composio calls must use the identity-bound /v1/composio API",
      host: rec.host,
    };
  }
  if (parsed.protocol !== "https:") {
    return { status: 403, code: "scheme_not_allowed", message: "only https targets are allowed", host: rec.host };
  }
  if (
    rec.injection?.actor
      ? !rec.host || parsed.hostname.toLowerCase() !== rec.host.toLowerCase()
      : !brokerHostMatches(parsed, rec.host)
  ) {
    return {
      status: 403,
      code: "host_not_allowed",
      message: "url host is not the credential's pinned host",
      host: rec.host,
    };
  }
  if (parsed.username || parsed.password) {
    return { status: 403, code: "scheme_not_allowed", message: "only plain https targets are allowed", host: rec.host };
  }
  if (rec.injection?.actor && parsed.port) {
    return {
      status: 403,
      code: "port_not_allowed",
      message: "actor-attested credentials require standard HTTPS",
      host: rec.host,
    };
  }
  if (!brokerMethodAllowed(method, rec.allowedMethods)) {
    return {
      status: 403,
      code: "method_not_allowed",
      message: `method ${method} is not allowed for this credential`,
      host: rec.host,
    };
  }
  if (!brokerPathAllowed(parsed.pathname, rec.allowedPathPrefixes)) {
    return {
      status: 403,
      code: "path_not_allowed",
      message: "url path is not in the credential's allowlist",
      host: rec.host,
    };
  }
  return null;
}

export function brokerRequestHeaders(
  rec: DecryptedServiceCredential,
  caller: Record<string, string>,
  actor?: string,
): Record<string, string> {
  const injected = {
    ...credentialRequestHeaders(rec),
    ...(rec.injection?.actor && actor ? attestedActorHeaders(actor) : {}),
  };
  const owned = new Set(Object.keys(injected).map((name) => name.toLowerCase()));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(caller)) if (!owned.has(name.toLowerCase())) headers[name] = value;
  return { ...headers, ...injected };
}

type CredentialGrant = { rec: DecryptedServiceCredential; actor?: string } | (BrokerDenial & { rec?: undefined });

export async function grantedCredential(
  claims: CapabilityClaims,
  slug: string,
  reader: ServiceCredentialReader,
  orgScopeId: ScopeId,
  appBorrows: (deployment: string, slug: string) => Promise<boolean>,
): Promise<CredentialGrant> {
  if (!Array.isArray(claims.credentials) || !claims.credentials.includes(slug))
    return { status: 403, code: "not_entitled", message: "this session is not entitled to that credential", host: "" };
  let rec: DecryptedServiceCredential | null;
  try {
    rec = await reader.getServiceCredentialSecret(orgScopeId, slug);
  } catch (error) {
    if (!(error instanceof KeychainError)) throw error;
    return { status: error.status, code: "credential_unavailable", message: error.message, host: "" };
  }
  if (!rec || !rec.enabled || rec.delivery === "env")
    return {
      status: 404,
      code: "credential_unavailable",
      message: "credential not found or disabled",
      host: rec?.host ?? "",
    };
  if (claims.deployment && !rec.deployments)
    return {
      status: 403,
      code: "not_available_to_deployments",
      message: "this credential is switched off for published apps",
      host: rec.host,
    };
  if (claims.deployment && !(await appBorrows(claims.deployment, slug)))
    return {
      status: 403,
      code: "not_granted_to_app_audience",
      message: "this credential is not granted to everyone who can use this app",
      host: rec.host,
    };
  if (credentialInjectionError(rec.injection))
    return {
      status: 503,
      code: "invalid_injection",
      message: "credential injection configuration is invalid",
      host: rec.host,
    };
  const actor = attestableActor(claims.actorId);
  if (rec.injection?.actor && !actor)
    return {
      status: 403,
      code: "invalid_actor",
      message: `actor identity cannot be attested. ${UNATTESTABLE_ACTOR_FIX}`,
      host: rec.host,
    };
  if (
    rec.injection?.actor &&
    !attestsInAudience(
      rec.injection.audience,
      actor,
      claims.deployment ? claims.scopeId : claims.audienceScopeId,
      claims,
    )
  ) {
    const refusal = new OutsideAudience("this credential");
    return { status: 403, code: refusal.code, message: refusal.message, host: rec.host };
  }
  return { rec, ...(rec.injection?.actor && actor ? { actor } : {}) };
}

export async function admitBrokerDailyCall(
  tenant: Tenant,
  slug: string,
  rec: DecryptedServiceCredential,
  usage: CredentialUsageSink | undefined,
): Promise<BrokerDenial | null> {
  if (rec.maxRequestsPerDay === undefined) return null;
  let admitted: boolean;
  try {
    if (!usage) throw new Error("no usage ledger");
    admitted = await usage.admitDailyCall(tenant, slug, rec.maxRequestsPerDay);
  } catch (err) {
    console.error(`[credential-broker] daily cap check failed for ${slug}:`, errMessage(err));
    return {
      status: 503,
      code: "daily_cap_unavailable",
      message: "the credential's daily request cap could not be checked",
      host: rec.host,
    };
  }
  if (!admitted)
    return {
      status: 429,
      code: "daily_cap_reached",
      message: `this credential has used its ${rec.maxRequestsPerDay} requests for today (UTC); it resets at 00:00 UTC`,
      host: rec.host,
    };
  return null;
}

export async function brokerCredentialCall(opts: {
  tenant: Tenant;
  claims: CapabilityClaims;
  body: BrokerRequest;
  orgScopeId: ScopeId;
  reader: ServiceCredentialReader;
  appBorrows: (deployment: string, slug: string) => Promise<boolean>;
  fetchImpl: BrokerFetch;
  usage?: CredentialUsageSink;
  audit?: BrokerAudit;
  reviews?: Pick<ReviewStore, "get">;
  approvedMerge?: true;
}): Promise<BrokerResult> {
  const { tenant, claims, body, orgScopeId, reader, fetchImpl } = opts;
  const slug = typeof body.credential === "string" ? body.credential : "";
  const method = (typeof body.method === "string" ? body.method : "GET").toUpperCase();
  const rawUrl = typeof body.url === "string" ? body.url : "";

  const deny = (httpStatus: number, code: string, message: string, host: string): BrokerResult => {
    opts.usage?.record(tenant, {
      slug,
      host,
      status: "denied",
      scopeLabel: claims.scopeId,
      principalId: claims.actorId,
    });
    opts.audit?.({
      principalId: claims.actorId,
      action: "credential.broker.denied",
      resource: slug || "(none)",
      scopeLabel: claims.scopeId,
      status: "denied",
      detail: code,
    });
    return { status: httpStatus, json: { error: code, message } };
  };

  if (!slug || !rawUrl) {
    return { status: 400, json: { error: "bad_request", message: "credential (slug) and url are required" } };
  }
  const grant = await grantedCredential(claims, slug, reader, orgScopeId, opts.appBorrows);
  if (!grant.rec) return deny(grant.status, grant.code, grant.message, grant.host);
  const { rec, actor } = grant;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return deny(400, "bad_url", "url is not a valid absolute URL", rec.host);
  }
  const enqueue = body.operation === "enqueue_github_pull_request";
  if (body.operation !== undefined && !enqueue)
    return deny(400, "bad_request", "unknown credential broker operation", rec.host);
  const policyDenial =
    brokerRequestDenial(rec, method, parsed, body.headers) ??
    (enqueue ? brokerRequestDenial(rec, "POST", GITHUB_GRAPHQL, undefined) : null);
  if (policyDenial) return deny(policyDenial.status, policyDenial.code, policyDenial.message, policyDenial.host);
  const request = async (url: URL, init: Parameters<BrokerFetch>[1]): Promise<BrokerResult> => {
    const capDenial = await admitBrokerDailyCall(tenant, slug, rec, opts.usage);
    if (capDenial) return deny(capDenial.status, capDenial.code, capDenial.message, capDenial.host);
    let resp: BrokerFetchResponse;
    try {
      resp = await fetchImpl(url.toString(), init);
    } catch (err) {
      if (err instanceof PrivateNetworkAddressError) return deny(403, "host_not_allowed", err.message, rec.host);
      opts.usage?.record(tenant, {
        slug,
        host: rec.host,
        status: "error",
        scopeLabel: claims.scopeId,
        principalId: claims.actorId,
      });
      opts.audit?.({
        principalId: claims.actorId,
        action: "credential.broker.error",
        resource: slug,
        scopeLabel: claims.scopeId,
        status: "error",
        detail: brokerAuditError(err, rec.secret),
      });
      return UPSTREAM_UNREACHABLE;
    }
    const result = await relayedResult(resp);
    opts.usage?.record(tenant, {
      slug,
      host: rec.host,
      status: "ok",
      upstreamStatus: resp.status,
      scopeLabel: claims.scopeId,
      principalId: claims.actorId,
    });
    opts.audit?.({
      principalId: claims.actorId,
      action: "credential.broker.use",
      resource: slug,
      scopeLabel: claims.scopeId,
      status: "ok",
      ...(claims.deployment ? { detail: `deployment:${claims.deployment}` } : {}),
    });
    return result;
  };
  const merge =
    claims.autoPilot || opts.approvedMerge || enqueue
      ? await autoPilotMergeCheck(
          method,
          parsed,
          typeof body.body === "string" ? body.body : undefined,
          opts.reviews,
          async (path) => {
            const read = new URL(path, "https://api.github.com");
            const denial = brokerRequestDenial(rec, "GET", read, undefined);
            if (denial) return { why: `${denial.code}: ${denial.message}` };
            const response = await request(read, { method: "GET", headers: brokerRequestHeaders(rec, {}, actor) });
            const relayed = response.json as { status?: number; body?: string; error?: string; message?: string };
            if (relayed.error) return { why: `${relayed.error}: ${relayed.message}` };
            if (relayed.status !== 200 || typeof relayed.body !== "string")
              return { why: `GitHub answered HTTP ${relayed.status}: ${relayed.body ?? ""}` };
            try {
              return { json: JSON.parse(relayed.body) as unknown };
            } catch (err) {
              return { why: `GitHub's answer was not JSON: ${errMessage(err)}` };
            }
          },
          opts.approvedMerge,
          enqueue,
        )
      : null;
  if (typeof merge === "string") return deny(403, "auto_pilot_merge_held", merge, rec.host);
  if (!merge && opts.approvedMerge)
    return deny(403, "auto_pilot_merge_held", "Only a reviewed GitHub pull request can use consent.", rec.host);
  if (merge?.needsConsent && !opts.approvedMerge) {
    const reason = `auto-pilot holds this merge: commit ${merge.target.sha} needs a person to approve this merge.`;
    return { ...deny(403, "auto_pilot_merge_held", reason, rec.host), mergeConsent: merge.target };
  }
  if (enqueue && !merge?.queuePullId)
    return deny(403, "auto_pilot_merge_held", "Only a reviewed GitHub pull request can be queued.", rec.host);
  const result = merge?.queuePullId
    ? queueResult(
        await request(GITHUB_GRAPHQL, {
          method: "POST",
          headers: brokerRequestHeaders(rec, { "content-type": "application/json" }, actor),
          body: JSON.stringify({
            query: ENQUEUE_PULL_REQUEST,
            variables: { input: { pullRequestId: merge.queuePullId, expectedHeadOid: merge.target.sha } },
          }),
        }),
      )
    : await request(parsed, {
        method,
        headers: brokerRequestHeaders(rec, callerHeaders(body.headers), actor),
        ...(typeof body.body === "string" ? { body: body.body } : {}),
      });
  if (merge && (opts.approvedMerge || enqueue)) {
    const status = upstreamStatus(result);
    opts.audit?.({
      principalId: claims.actorId,
      action: opts.approvedMerge ? "credential.broker.merge_consent" : "credential.broker.merge_queue",
      resource: slug,
      scopeLabel: claims.scopeId,
      status: status >= 200 && status < 300 ? "ok" : "error",
      detail: `${describeMerge(merge.target)} (HTTP ${status})`,
    });
  }
  return result;
}
