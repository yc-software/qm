import { orgId as configOrgId } from "../config.ts";
import { Readable } from "node:stream";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { personalScope, scopeId as makeScopeId } from "../types.ts";
import {
  credentialHandle,
  type DecryptedServiceCredential,
  type Keychain,
  type ServiceCredentialReader,
  KeychainError,
  isValidCredentialSlug,
  isComposioHost,
} from "../credentials/keychain.ts";
import { personalCredentialId, personalGitBasicCredential, personalGitRemote } from "../credentials/personal-git.ts";
import { ACTOR_HEADERS, samePerson } from "../directory/person.ts";
import {
  admitBrokerDailyCall,
  brokerMethodAllowed,
  brokerPathAllowed,
  brokerRequestHeaders,
  grantedCredential,
  UPSTREAM_UNREACHABLE,
} from "./credential-broker.ts";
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

function callerHeaders(ctx: BaseCtx): Record<string, string> {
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

function recordDenied(ctx: BaseCtx, claims: CapabilityClaims, slug: string, host: string, code: string): void {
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
    detail: code,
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
): void {
  recordDenied(ctx, claims, slug, host, code);
  sendJson(ctx.res, status, { error: code, message });
}

function personalGitCredentials(keychain: Keychain, actorId: string): ServiceCredentialReader {
  return {
    async getServiceCredentialSecret(_orgScopeId, handle) {
      const id = personalCredentialId(handle);
      const credential = id ? await keychain.getCredential(id) : null;
      const remote =
        credential && samePerson(credential.ownerId, actorId) && credentialHandle(credential) === handle
          ? personalGitRemote(credential)
          : undefined;
      if (!credential || !remote) return null;
      const materialized = await keychain.materializeOwnById(actorId, credential.id, personalScope(actorId));
      const secret =
        materialized.kind === "env"
          ? materialized.env.find((entry) => entry.key === credential.envKey)?.value
          : undefined;
      if (!secret) return null;
      return {
        slug: handle,
        name: credential.service,
        secret: personalGitBasicCredential(remote, secret),
        delivery: "broker",
        host: remote.host,
        injection: { scheme: "Basic " },
        allowedMethods: ["GET", "POST"],
        deployments: false,
        enabled: true,
      };
    },
  };
}

const GIT_POST_SUFFIXES = ["/git-upload-pack", "/git-receive-pack"] as const;

function isGitSmartHttpRequest(method: string, pathname: string, search: string): boolean {
  const suffix =
    method === "GET" ? "/info/refs" : (GIT_POST_SUFFIXES.find((candidate) => pathname.endsWith(candidate)) ?? "");
  if (!suffix || !pathname.endsWith(suffix)) return false;
  const repoPath = pathname.slice(0, -suffix.length);
  if (!repoPath.startsWith("/") || repoPath.length <= 1 || !repoPath.slice(1).split("/").every(Boolean)) return false;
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
  const reader = isValidCredentialSlug(slug)
    ? ctx.deps.serviceCreds
    : ctx.deps.keychain && personalGitCredentials(ctx.deps.keychain, claims.actorId);
  if (!reader) return sendJson(ctx.res, 404, { error: "not_found" });
  let grant: Awaited<ReturnType<typeof grantedCredential>>;
  try {
    grant = await grantedCredential(claims, slug, reader, makeScopeId("org", configOrgId()), appBorrows(ctx));
  } catch (error) {
    if (!(error instanceof KeychainError)) throw error;
    return sendDenied(ctx, claims, error.status, "credential_unavailable", error.message, slug, "");
  }
  if (!grant.rec) return sendDenied(ctx, claims, grant.status, grant.code, grant.message, slug, grant.host);
  const { rec, actor } = grant;
  if (Object.keys(ctx.req.headers).some((key) => ACTOR_HEADERS.includes(key.toLowerCase()))) {
    return sendDenied(ctx, claims, 400, "reserved_header", "actor headers are set only by the broker", slug, rec.host);
  }
  if (!brokerMethodAllowed(method, rec.allowedMethods)) {
    return sendDenied(
      ctx,
      claims,
      403,
      "method_not_allowed",
      `method ${method} is not allowed for this credential`,
      slug,
      rec.host,
    );
  }
  if (!rec.host) return sendDenied(ctx, claims, 403, "host_not_allowed", "credential host is invalid", slug, rec.host);
  let upstream: URL;
  try {
    upstream = gitUrlFor(rec, upstreamPath, ctx.url.search);
  } catch {
    return sendDenied(ctx, claims, 403, "host_not_allowed", "credential host is invalid", slug, rec.host);
  }
  if (upstream.username || upstream.password) {
    return sendDenied(ctx, claims, 403, "host_not_allowed", "credential host is invalid", slug, rec.host);
  }
  if (rec.injection?.actor && upstream.port) {
    return sendDenied(
      ctx,
      claims,
      403,
      "port_not_allowed",
      "actor-attested credentials require standard HTTPS",
      slug,
      rec.host,
    );
  }
  if (isComposioHost(upstream.hostname))
    return sendDenied(ctx, claims, 403, "backend_only", "Composio calls must use /v1/composio", slug, rec.host);
  if (!brokerPathAllowed(upstream.pathname, rec.allowedPathPrefixes)) {
    return sendDenied(
      ctx,
      claims,
      403,
      "path_not_allowed",
      "url path is not in the credential's allowlist",
      slug,
      rec.host,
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
  const capDenial = await admitBrokerDailyCall(tenantOf(ctx), slug, rec, ctx.deps.credentialUsage);
  if (capDenial)
    return sendDenied(ctx, claims, capDenial.status, capDenial.code, capDenial.message, slug, capDenial.host);

  const headers = brokerRequestHeaders(rec, callerHeaders(ctx), actor);

  let upstreamResp: GitHttpFetchResponse;
  try {
    upstreamResp = await (ctx.deps.gitHttpFetch ?? realGitHttpFetch)(upstream.toString(), {
      method,
      headers,
      ...(method === "POST" ? { body: ctx.req } : {}),
    });
  } catch (err) {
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
      detail: errMessage(err),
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
