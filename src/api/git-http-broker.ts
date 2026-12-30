import { orgId as configOrgId } from "../config.ts";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { scopeId as makeScopeId } from "../types.ts";
import { type DecryptedServiceCredential, isValidCredentialSlug } from "../credentials/keychain.ts";
import { brokerCredentialReader, personalCredentialId } from "../credentials/personal-git.ts";
import {
  admitBrokerDailyCall,
  brokerAuditError,
  brokerRequestDenial,
  brokerRequestHeaders,
  grantedCredential,
  UPSTREAM_UNREACHABLE,
} from "./credential-broker.ts";
import { GITLAB, gitRemoteAt } from "../credentials/git-remotes.ts";
import { sendJson } from "./http.ts";
import { relayStream } from "../../plugins/chassis/src/http.ts";
import { tenantOf, type BaseCtx } from "./routes/route.ts";
import { appBorrows } from "./routes/credentials.ts";
import { proxyHeaders } from "../util/http-proxy.ts";
import { errMessage } from "../util/errors.ts";
import { PrivateNetworkAddressError, publicFetch } from "../util/network.ts";

export const GIT_HTTP_BROKER_PREFIX = "/v1/credentials/git/";

const ALLOWED_GIT_HEADERS = new Set([
  "accept",
  "content-encoding",
  "content-length",
  "content-type",
  "git-protocol",
  "user-agent",
]);

interface GitHttpFetchResponse {
  status: number;
  headers?: Record<string, string>;
  body?: NodeJS.ReadableStream | null;
}

export type GitHttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: NodeJS.ReadableStream },
) => Promise<GitHttpFetchResponse>;

const realGitHttpFetch: GitHttpFetch = async (url, init) => {
  const req: RequestInit & { duplex?: "half" } = {
    method: init.method,
    headers: init.headers,
    redirect: "manual",
    ...(init.body ? { body: init.body as unknown as RequestInit["body"], duplex: "half" as const } : {}),
  };
  const resp = await publicFetch(url, req);
  const headers: Record<string, string> = {};
  resp.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    status: resp.status,
    headers,
    body: resp.body ? Readable.fromWeb(resp.body as ReadableStream<Uint8Array>) : null,
  };
};

function parseBrokerPath(pathname: string): { slug: string; upstreamPath: string } | null {
  if (!pathname.startsWith(GIT_HTTP_BROKER_PREFIX)) return null;
  const rest = pathname.slice(GIT_HTTP_BROKER_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return null;
  }
  if (!isValidCredentialSlug(slug) && !personalCredentialId(slug)) return null;
  const upstreamPath = `/${rest.slice(slash + 1)}`;
  if (upstreamPath === "/" || upstreamPath.includes("\0")) return null;
  return { slug, upstreamPath };
}

function forwardedGitHeaders(ctx: BaseCtx): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(ctx.req.headers)) {
    const lower = key.toLowerCase();
    if (typeof value === "string" && ALLOWED_GIT_HEADERS.has(lower)) headers[lower] = value;
  }
  return headers;
}

function responseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return proxyHeaders(headers ?? {}, ["content-encoding", "content-length"]);
}

function recordDenied(ctx: BaseCtx, claims: CapabilityClaims, slug: string, host: string, detail: string): void {
  ctx.deps.credentialUsage.record(tenantOf(ctx), {
    slug,
    host,
    status: "denied",
    scopeLabel: claims.scopeId,
    principalId: claims.actorId,
  });
  ctx.deps.auditLog.record(tenantOf(ctx), {
    at: Date.now(),
    principalId: claims.actorId,
    action: "credential.git.denied",
    resource: slug || "(none)",
    scopeLabel: claims.scopeId,
    status: "denied",
    detail,
  });
}

function sendDenied(
  ctx: BaseCtx,
  claims: CapabilityClaims,
  status: number,
  code: string,
  message: string,
  slug: string,
  host: string,
  detail = code,
): void {
  recordDenied(ctx, claims, slug, host, detail);
  sendJson(ctx.res, status, { error: code, message });
}

const GIT_POST_SUFFIXES = ["/git-upload-pack", "/git-receive-pack"] as const;

function isGitSmartHttpRequest(method: string, pathname: string, search: string): boolean {
  const suffix =
    method === "GET" ? "/info/refs" : (GIT_POST_SUFFIXES.find((candidate) => pathname.endsWith(candidate)) ?? "");
  if (!suffix || !pathname.endsWith(suffix)) return false;
  const repoPath = pathname.slice(0, -suffix.length);
  if (!repoPath.startsWith("/") || repoPath.length <= 1 || !repoPath.slice(1).split("/").every(Boolean)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(repoPath);
  } catch {
    return false;
  }
  if (
    decoded.includes("\0") ||
    decoded.includes("?") ||
    decoded.includes("#") ||
    decoded.includes("\\") ||
    decoded.split("/").length !== repoPath.split("/").length
  ) {
    return false;
  }
  if (method === "GET") {
    return search === "" || search === "?service=git-upload-pack" || search === "?service=git-receive-pack";
  }
  return search === "";
}

function gitUrlFor(rec: DecryptedServiceCredential, upstreamPath: string, search: string): URL {
  const upstream = new URL(`https://${rec.host}${upstreamPath}`);
  upstream.search = search;
  return upstream;
}

const PKT_LENGTH_DIGITS = 4;

class PushRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const unreadablePush = (why: string) =>
  new PushRefused("push_unreadable", `QM checks a push to GitLab for push options, and this one ${why}`);

async function* pushWithoutOptions(req: IncomingMessage) {
  if (req.headers["content-encoding"]) throw unreadablePush("is compressed");
  let held = Buffer.alloc(0);
  let refsEnded = false;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    if (refsEnded) {
      yield chunk;
      continue;
    }
    held = Buffer.concat([held, chunk]);
    let at = 0;
    while (held.length >= at + PKT_LENGTH_DIGITS) {
      const length = Number(`0x${held.toString("latin1", at, at + PKT_LENGTH_DIGITS)}`);
      refsEnded = length === 0;
      if (refsEnded) break;
      if (!Number.isInteger(length) || length < PKT_LENGTH_DIGITS) throw unreadablePush("has a malformed ref update");
      if (held.length < at + length) break;
      const [, capabilities] = held.toString("latin1", at, at + length).split("\0");
      if (capabilities?.includes("push-options"))
        throw new PushRefused(
          "push_options_not_allowed",
          "auto-pilot pushes to GitLab without push options, which can merge past the review; push without -o",
        );
      at += length;
    }
    const checked = refsEnded ? held : held.subarray(0, at);
    if (checked.length) yield checked;
    held = held.subarray(checked.length);
  }
  if (!refsEnded) throw unreadablePush("ended before its list of ref updates did");
}

export async function brokerGitHttp(ctx: BaseCtx): Promise<void> {
  const parsed = parseBrokerPath(ctx.pathname);
  if (!parsed) return sendJson(ctx.res, 404, { error: "not_found" });
  const { slug, upstreamPath } = parsed;
  const method = ctx.method.toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return sendJson(ctx.res, 405, { error: "method_not_allowed", message: "git smart HTTP supports GET and POST" });
  }
  const claims = ctx.capability;
  if (!claims) return sendJson(ctx.res, 401, { error: "unauthorized" });
  const reader = brokerCredentialReader(slug, ctx.deps, claims.actorId, "git");
  if (!reader) return sendJson(ctx.res, 404, { error: "not_found" });
  const grant = await grantedCredential(claims, slug, reader, makeScopeId("org", configOrgId()), appBorrows(ctx));
  if (!grant.rec)
    return sendDenied(ctx, claims, grant.status, grant.code, grant.message, slug, grant.host, grant.detail);
  const { rec, actor } = grant;
  if (!rec.host) return sendDenied(ctx, claims, 403, "host_not_allowed", "credential host is invalid", slug, rec.host);
  let upstream: URL;
  try {
    upstream = gitUrlFor(rec, upstreamPath, ctx.url.search);
  } catch (err) {
    return sendDenied(
      ctx,
      claims,
      403,
      "host_not_allowed",
      `credential host is invalid: ${errMessage(err)}`,
      slug,
      rec.host,
    );
  }
  const policyDenial = brokerRequestDenial(rec, method, upstream, ctx.req.headers);
  if (policyDenial) {
    return sendDenied(
      ctx,
      claims,
      policyDenial.status,
      policyDenial.code,
      policyDenial.message,
      slug,
      policyDenial.host,
    );
  }
  if (!isGitSmartHttpRequest(method, upstream.pathname, upstream.search)) {
    return sendDenied(
      ctx,
      claims,
      403,
      "path_not_allowed",
      "only git smart-HTTP endpoints (/info/refs, /git-upload-pack, /git-receive-pack) are allowed",
      slug,
      rec.host,
    );
  }
  const checkedPush =
    claims.autoPilot && gitRemoteAt(upstream.hostname) === GITLAB && upstream.pathname.endsWith("/git-receive-pack");
  const capDenial = await admitBrokerDailyCall(tenantOf(ctx), slug, rec, ctx.deps.credentialUsage);
  if (capDenial)
    return sendDenied(ctx, claims, capDenial.status, capDenial.code, capDenial.message, slug, capDenial.host);

  const headers = brokerRequestHeaders(rec, forwardedGitHeaders(ctx), actor);

  let upstreamResp: GitHttpFetchResponse;
  try {
    upstreamResp = await (ctx.deps.gitHttpFetch ?? realGitHttpFetch)(upstream.toString(), {
      method,
      headers,
      ...(method === "POST" ? { body: checkedPush ? Readable.from(pushWithoutOptions(ctx.req)) : ctx.req } : {}),
    });
  } catch (err) {
    const refused = [err, (err as Error).cause].find((error) => error instanceof PushRefused);
    if (refused) {
      const { code, message } = refused;
      return sendDenied(ctx, claims, 403, code, message, slug, rec.host, `${code}: ${message}`);
    }
    if (err instanceof PrivateNetworkAddressError) {
      return sendDenied(ctx, claims, 403, "host_not_allowed", err.message, slug, rec.host);
    }
    ctx.deps.credentialUsage.record(tenantOf(ctx), {
      slug,
      host: rec.host,
      status: "error",
      scopeLabel: claims.scopeId,
      principalId: claims.actorId,
    });
    ctx.deps.auditLog.record(tenantOf(ctx), {
      at: Date.now(),
      principalId: claims.actorId,
      action: "credential.git.error",
      resource: slug,
      scopeLabel: claims.scopeId,
      status: "error",
      detail: brokerAuditError(err, rec.secret),
    });
    return sendJson(ctx.res, UPSTREAM_UNREACHABLE.status, UPSTREAM_UNREACHABLE.json);
  }

  ctx.deps.credentialUsage.record(tenantOf(ctx), {
    slug,
    host: rec.host,
    status: "ok",
    upstreamStatus: upstreamResp.status,
    scopeLabel: claims.scopeId,
    principalId: claims.actorId,
  });
  ctx.deps.auditLog.record(tenantOf(ctx), {
    at: Date.now(),
    principalId: claims.actorId,
    action: "credential.git.use",
    resource: slug,
    scopeLabel: claims.scopeId,
    status: "ok",
    ...(claims.deployment ? { detail: `deployment:${claims.deployment}` } : {}),
  });
  ctx.res.writeHead(upstreamResp.status, responseHeaders(upstreamResp.headers));
  if (!upstreamResp.body) {
    ctx.res.end();
    return;
  }
  relayStream(upstreamResp.body, ctx.res);
}
