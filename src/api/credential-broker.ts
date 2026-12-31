import type { WatchWrite } from "../cron/watch.ts";
import type { Tenant } from "../tenants/context.ts";
import { isComposioHost, GitLabLoginError, KeychainError } from "../credentials/keychain.ts";
import { errMessage, errorCategory, swallow } from "../util/errors.ts";
import { PrivateNetworkAddressError, publicFetch } from "../util/network.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import { maskSecretLiterals, redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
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
import { GITLAB } from "../credentials/git-remotes.ts";
import { isGitLab, takesJson } from "../auto-pilot/gitlab-hold.ts";
import {
  autoPilotMergeCheck,
  changesIn,
  mergeStatus,
  pullStatusRead,
  type PullEvidence,
  type MergeTarget,
  verifiedPullContext,
  reviewedHead,
  type ReviewedTarget,
} from "../auto-pilot/merge-gate.ts";
import { enqueuePull, markReady, type ForgeRequest } from "../auto-pilot/github-merge.ts";
import { refusalStatus } from "../auto-pilot/merge-consent.ts";
import type { MergeApproval, SubmissionApproval } from "../auto-pilot/merge-submission.ts";
import { submitMergeRequest } from "../auto-pilot/gitlab-merge.ts";
import { describeMerge } from "../auto-pilot/merge-judge.ts";
import type { ReviewStore } from "../auto-pilot/review.ts";
import { cronIdOf } from "../sessions/session-store.ts";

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
  mergeStatusFor?: unknown;
  mergeQuestionFor?: unknown;
  credential?: unknown;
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
  mergeContext?: ReviewedTarget;
  mergeConsent?: ReviewedTarget;
  pull?: PullEvidence;
  mergeQuestion?: ReviewedTarget;
}

const ALLOWED_CALLER_HEADERS = new Set(["accept", "accept-language", "content-type", "user-agent"]);

const MAX_RESPONSE_BYTES = 5_000_000;

export function callerHeaders(raw: unknown, asJson = false): Record<string, string> {
  const caller: Record<string, string> = asJson ? { "content-type": "application/json" } : {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (
        typeof v === "string" &&
        ALLOWED_CALLER_HEADERS.has(k.toLowerCase()) &&
        !(asJson && k.toLowerCase() === "content-type")
      )
        caller[k] = v;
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

export const UPSTREAM_UNREACHABLE: BrokerResult = {
  status: 502,
  json: { error: "upstream_unreachable", message: "the credential's host could not be reached" },
};

export function brokerAuditError(err: unknown, secret: string, redact = redactSecrets): string {
  const trimmed = secret.trim();
  const variants = [secret, trimmed].flatMap((value) => (value ? [value, JSON.stringify(value).slice(1, -1)] : []));
  const mask = createExactSecretValueMasker(variants);
  return redact(mask(errMessage(err)));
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
  detail?: string;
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
    const code = "credential_unavailable";
    const detail = error instanceof GitLabLoginError ? `${code}: ${brokerAuditError(error, "")}` : undefined;
    return { status: error.status, code, message: error.message, host: "", detail };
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
    console.error(
      `[credential-broker] daily cap check failed for ${slug}:`,
      usage ? errorCategory(err) : "no usage ledger",
    );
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
  scheduledSubmission?: (
    id: string,
    target: ReviewedTarget,
    mode: WatchWrite,
    approve?: SubmissionApproval,
  ) => Promise<true | string>;
  claims: CapabilityClaims;
  body: BrokerRequest;
  orgScopeId: ScopeId;
  reader: ServiceCredentialReader;
  appBorrows: (deployment: string, slug: string) => Promise<boolean>;
  fetchImpl: BrokerFetch;
  usage?: CredentialUsageSink;
  audit?: BrokerAudit;
  reviews?: Pick<ReviewStore, "get">;
  recordPullRead?: (verify: () => Promise<ReviewedTarget | undefined>) => Promise<void>;
  approvalRevision?: (repo: string) => Promise<string>;
  approval?: MergeApproval;
  fullAutonomy?: () => Promise<boolean>;
}): Promise<BrokerResult> {
  const { tenant, claims, body, orgScopeId, reader, fetchImpl } = opts;
  const slug = typeof body.credential === "string" ? body.credential : "";
  const method = (typeof body.method === "string" ? body.method : "GET").toUpperCase();
  const rawUrl = typeof body.url === "string" ? body.url : "";

  const log = (status: "denied" | "error" | "ok", host: string, detail?: string, upstreamStatus?: number): void => {
    opts.usage?.record(tenant, {
      slug,
      host,
      status,
      ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
      scopeLabel: claims.scopeId,
      principalId: claims.actorId,
    });
    opts.audit?.({
      principalId: claims.actorId,
      action: `credential.broker.${status === "ok" ? "use" : status}`,
      resource: slug || "(none)",
      scopeLabel: claims.scopeId,
      status,
      ...(detail === undefined ? {} : { detail }),
    });
  };
  const deny = (httpStatus: number, code: string, message: string, host: string, detail = code): BrokerResult => {
    log("denied", host, detail);
    return { status: httpStatus, json: { error: code, message } };
  };

  if (!slug || !rawUrl) {
    return { status: 400, json: { error: "bad_request", message: "credential (slug) and url are required" } };
  }
  const grant = await grantedCredential(claims, slug, reader, orgScopeId, opts.appBorrows);
  if (!grant.rec) return deny(grant.status, grant.code, grant.message, grant.host, grant.detail);
  const { rec, actor } = grant;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return deny(400, "bad_url", "url is not a valid absolute URL", rec.host);
  }
  const policyDenial = brokerRequestDenial(rec, method, parsed, body.headers);
  if (policyDenial) return deny(policyDenial.status, policyDenial.code, policyDenial.message, policyDenial.host);
  let scheduledWrite: { id: string; target: ReviewedTarget; mode: WatchWrite } | undefined;
  let approve: SubmissionApproval | undefined;
  const request = async (url: URL, init: Parameters<BrokerFetch>[1]): Promise<BrokerResult> => {
    const capDenial = await admitBrokerDailyCall(tenant, slug, rec, opts.usage);
    if (capDenial) return deny(capDenial.status, capDenial.code, capDenial.message, capDenial.host);
    if (scheduledWrite && init.method !== "GET") {
      const { id, target, mode } = scheduledWrite;
      const decision = await opts.scheduledSubmission?.(id, target, mode, approve);
      if (decision !== true)
        return deny(403, "auto_pilot_merge_held", decision ?? "Could not verify the PR watch.", rec.host);
    }
    let resp: BrokerFetchResponse;
    try {
      resp = await fetchImpl(url.toString(), init);
    } catch (err) {
      if (err instanceof PrivateNetworkAddressError) return deny(403, "host_not_allowed", err.message, rec.host);
      log("error", rec.host, brokerAuditError(err, rec.secret));
      return UPSTREAM_UNREACHABLE;
    }
    const result = await relayedResult(resp);
    log("ok", rec.host, claims.deployment ? `deployment:${claims.deployment}` : undefined, resp.status);
    return result;
  };
  const forge: ForgeRequest = async (path, payload, write = "POST") => {
    const url = new URL(path, isGitLab(parsed) ? "https://gitlab.com" : "https://api.github.com");
    const verb = payload ? write : "GET";
    const denial = brokerRequestDenial(rec, verb, url, undefined);
    if (denial) return deny(denial.status, denial.code, denial.message, denial.host);
    return request(url, {
      method: verb,
      headers: brokerRequestHeaders(rec, payload ? { "content-type": "application/json" } : {}, actor),
      ...(payload ? { body: payload } : {}),
    });
  };
  if (body.mergeQuestionFor !== undefined) {
    if (!claims.autoPilot || method !== "GET" || body.mergeStatusFor !== undefined || body.body !== undefined)
      return deny(400, "bad_request", "Use an auto-pilot GET with only the merge question and no body.", rec.host);
    const status = await mergeStatus(parsed, body.mergeQuestionFor, forge);
    if (status.status !== 200) return status;
    const target = "openTarget" in status ? status.openTarget : undefined;
    if (!target)
      return deny(
        403,
        "auto_pilot_merge_held",
        `Expected an open, unqueued PR at the reviewed head: ${status.json.body}`,
        rec.host,
      );
    const review = await reviewedHead(target, opts.reviews);
    if (typeof review === "string") return deny(403, "auto_pilot_merge_held", review, rec.host);
    const mergeQuestion = { ...target, from: review.subject.from! };
    return {
      ...deny(403, "auto_pilot_merge_held", "A personal merge question is required.", rec.host),
      mergeQuestion,
      pull: { changesAt: changesIn(forge, review.slug, mergeQuestion) },
    };
  }
  const verifiedContext = async (target: MergeTarget, base: unknown, mergeUrl?: URL) => {
    const mergeContext = await verifiedPullContext(
      target,
      base,
      forge,
      opts.reviews,
      mergeUrl ? { mergeUrl, actorId: claims.actorId } : undefined,
    );
    if (typeof mergeContext === "string") {
      swallow(`auto-pilot: cannot bind PR context run=${claims.runId}`, brokerAuditError(mergeContext, rec.secret));
      return;
    }
    return mergeContext;
  };
  if (body.mergeStatusFor !== undefined) {
    if (method !== "GET") return deny(400, "bad_request", "Merge status is read-only. Use GET.", rec.host);
    const status = await mergeStatus(parsed, body.mergeStatusFor, forge);
    if (!claims.autoPilot || !claims.chatReplyRunId || !("openTarget" in status) || !status.openTarget) return status;
    const mergeContext = await verifiedContext(status.openTarget, status.base);
    return mergeContext ? { status: status.status, json: status.json, mergeContext } : status;
  }
  const merge =
    claims.autoPilot || opts.approval?.asked
      ? await autoPilotMergeCheck(
          method,
          parsed,
          typeof body.body === "string" ? body.body : undefined,
          opts.reviews,
          forge,
          opts.approval?.asked ? true : undefined,
          opts.approvalRevision,
          opts.fullAutonomy,
        )
      : null;
  if (typeof merge === "string") {
    const code = "auto_pilot_merge_held";
    const why = isGitLab(parsed) ? `${code}: ${brokerAuditError(merge, rec.secret, maskSecretLiterals)}` : undefined;
    return deny(403, code, merge, rec.host, why);
  }
  if (!merge && opts.approval?.asked)
    return deny(403, "auto_pilot_merge_held", "Only a reviewed GitHub or GitLab change can use consent.", rec.host);
  if (merge?.needsConsent && !opts.approval?.asked) {
    const reason = `auto-pilot holds this merge: commit ${merge.target.sha} needs a person to approve this merge.`;
    return {
      ...deny(403, "auto_pilot_merge_held", reason, rec.host),
      mergeConsent: merge.target,
      ...(merge.pull ? { pull: merge.pull } : {}),
    };
  }
  const cronId = cronIdOf(claims.threadRef);
  const { approval } = opts;
  if (approval && merge && !merge.fullAutonomy && !merge.readyPullId)
    approve = async (watch) => {
      const current = await approval.check(merge.target, merge.pull, watch);
      if (current === true || "refusal" in current || !approval.asked) return current;
      return { refusal: { error: "auto_pilot_merge_held", message: current.absent } };
    };
  if (approve && !cronId) {
    const current = await approve();
    if (current !== true && "refusal" in current) {
      const { error, message } = current.refusal;
      return { ...deny(refusalStatus(current), error, message, rec.host), json: current.refusal };
    }
  }
  if (merge && cronId) {
    let mode: WatchWrite = "direct";
    if (merge.readyPullId) mode = "ready";
    else if (merge.queuePullId) mode = "queue";
    scheduledWrite = { id: cronId, target: merge.target, mode };
  }
  let result: BrokerResult;
  let action = opts.approval?.asked ? "credential.broker.merge_consent" : undefined;
  if (merge?.fullAutonomy) action ??= "credential.broker.full_autonomy_merge";
  if (merge && merge.target.host === GITLAB.host) {
    action ??= merge.queuePullId ? "credential.broker.merge_queue" : undefined;
    result = await submitMergeRequest(forge, merge.target, !!merge.queuePullId);
  } else if (merge?.readyPullId) {
    action = "credential.broker.ready";
    result = await markReady(forge, merge.readyPullId, merge.target.sha);
  } else if (merge?.queuePullId) {
    action ??= "credential.broker.merge_queue";
    result = await enqueuePull(forge, merge.queuePullId, merge.target.sha);
  } else {
    result = await request(parsed, {
      method,
      headers: brokerRequestHeaders(
        rec,
        callerHeaders(body.headers, claims.autoPilot && method !== "GET" && takesJson(parsed)),
        actor,
      ),
      ...(typeof body.body === "string" ? { body: body.body } : {}),
    });
  }
  if (
    method === "GET" &&
    body.body === undefined &&
    claims.autoPilot &&
    claims.chatReplyRunId &&
    claims.personAuthority &&
    !claims.ephemeral &&
    !claims.botActor &&
    !claims.externalSlack &&
    opts.recordPullRead &&
    opts.reviews
  ) {
    try {
      const read = pullStatusRead(parsed, result.json);
      if (read) await opts.recordPullRead(() => verifiedContext(read.target, read.base, read.mergeUrl));
    } catch (error) {
      swallow(`auto-pilot: cannot bind PR read run=${claims.runId}`, brokerAuditError(error, rec.secret));
    }
  }
  if (merge && action) {
    const status = upstreamStatus(result);
    opts.audit?.({
      principalId: claims.actorId,
      action,
      resource: slug,
      scopeLabel: claims.scopeId,
      status: status >= 200 && status < 300 ? "ok" : "error",
      detail: `${describeMerge(merge.target)} (HTTP ${status})`,
    });
  }
  return result;
}
