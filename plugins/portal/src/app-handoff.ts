import type { IncomingMessage, ServerResponse } from "node:http";
import { LRUCache } from "lru-cache";
import { signedHeaders, withSourceAuthNonce } from "../../chassis/src/core-client.ts";
import { isTenantId } from "../../chassis/src/tenant.ts";
import { open, safeEqual, seal } from "../../chassis/src/sealed.ts";
import { pkceChallenge, pkcePair } from "./oidc.ts";
import { clearCookie, handoffCookiePrefix, readCookie, setCookie } from "./session.ts";

interface AppTarget {
  tenant: string;
  host: string;
}

interface HandoffState {
  t: string;
  host: string;
  returnTo: string;
  jti: string;
  exp: number;
}

type HandoffClaims = HandoffState &
  (
    | { k: "prepare" }
    | { k: "confirm"; challenge: string }
    | { k: "app-handoff"; challenge: string; sub: string; name?: string }
  );

interface HandoffSession {
  sub: string;
  name?: string;
  t?: string;
  appOnly?: boolean;
}

export interface AppHandoffDeps {
  publicUrl: string;
  lookup(host: string): Promise<string | null>;
  handoffKey: Buffer;
  claim(jti: string): Promise<boolean>;
  session(req: IncomingMessage): HandoffSession | null;
  signOut(res: ServerResponse): void;
  signInApp(res: ServerResponse, who: { sub: string; name?: string; t: string; host: string }): void;
  page(res: ServerResponse, status: number, html: string): void;
  errorHtml(detail: string): string;
}

const HANDOFF_TTL_S = 60;

function hostName(value: string | undefined): string {
  return (value ?? "").toLowerCase().split(":")[0]!;
}

function hostReturnTo(value: string | null): string {
  return value && value.startsWith("/") && !value.startsWith("//") && !/[\\\x00-\x1f]/.test(value) ? value : "/";
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "cache-control": "no-store" });
  res.end();
}

export function coreAppHostTenant(coreApiUrl: string, signingSecret: string | undefined) {
  const cache = new LRUCache<string, { tenant: string | null }>({ max: 1_000, ttl: 60_000 });
  return async (host: string): Promise<string | null> => {
    const hit = cache.get(host);
    if (hit) return hit.tenant;
    const path = withSourceAuthNonce(`/v1/auth/broker/host-tenant?host=${encodeURIComponent(host)}`, signingSecret);
    const r = await fetch(`${coreApiUrl}${path}`, {
      headers: signedHeaders(signingSecret, "GET", path),
      signal: AbortSignal.timeout(4_000),
    });
    if (!r.ok) throw new Error(`host lookup failed: HTTP ${r.status}`);
    const { tenant, app } = (await r.json()) as { tenant?: unknown; app?: unknown };
    const found = app === true && isTenantId(tenant) ? tenant : null;
    cache.set(host, { tenant: found });
    return found;
  };
}

function openHandoff(token: string | null, key: Buffer): HandoffClaims | null {
  const p = open(token, key);
  if (!p || typeof p.exp !== "number" || Date.now() >= p.exp * 1000) return null;
  if (!isTenantId(p.t) || typeof p.host !== "string" || typeof p.jti !== "string" || typeof p.returnTo !== "string")
    return null;
  if (p.k !== "prepare" && p.k !== "confirm" && p.k !== "app-handoff") return null;
  if (p.k !== "prepare" && typeof p.challenge !== "string") return null;
  if (p.k === "app-handoff" && (typeof p.sub !== "string" || !p.sub)) return null;
  return p as unknown as HandoffClaims;
}

export function createAppHandoff(deps: AppHandoffDeps) {
  const shared = new URL(deps.publicUrl);
  const secure = shared.protocol === "https:";
  const cookie = (challenge: string) => handoffCookiePrefix(secure) + challenge;
  function invalid(res: ServerResponse, reason: string): void {
    console.warn(`[portal] app handoff refused: ${reason}`);
    deps.page(res, 400, deps.errorHtml("sign-in link expired or already used"));
  }

  function bind(res: ServerResponse): string {
    const { verifier, challenge } = pkcePair();
    res.appendHeader("set-cookie", setCookie(cookie(challenge), verifier, { secure, maxAge: HANDOFF_TTL_S }));
    return challenge;
  }

  async function consume(
    req: IncomingMessage,
    res: ServerResponse,
    challenge: string,
    id: string,
  ): Promise<string | null> {
    const name = cookie(challenge);
    const verifier = readCookie(req.headers.cookie, name);
    if (!verifier) return "missing browser cookie";
    if (!safeEqual(pkceChallenge(verifier), challenge)) return "browser mismatch";
    if (!(await deps.claim(id))) return "already claimed";
    res.appendHeader("set-cookie", clearCookie(name, "/", secure));
    return null;
  }

  function sendToApp(res: ServerResponse, claims: HandoffClaims): void {
    const origin = new URL(shared.origin);
    origin.hostname = claims.host;
    redirect(res, `${origin.origin}/auth/handoff?token=${seal(claims, deps.handoffKey)}`);
  }

  async function target(to: string | null): Promise<AppTarget | null> {
    let url: URL;
    try {
      url = new URL(to ?? "");
    } catch {
      return null;
    }
    if (url.protocol !== shared.protocol || url.port !== shared.port || url.username || url.password) return null;
    const tenant = await deps.lookup(hostName(url.host));
    return tenant ? { tenant, host: hostName(url.host) } : null;
  }

  return {
    async pin(returnTo: string): Promise<string | undefined> {
      const url = new URL(returnTo, shared);
      if (url.origin !== shared.origin || url.pathname !== "/auth/host") return undefined;
      return (await target(url.searchParams.get("to")))?.tenant ?? "";
    },

    async redeem(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      if (req.method !== "GET" || url.pathname !== "/auth/handoff") return false;
      const host = hostName(req.headers.host);
      const claims = openHandoff(url.searchParams.get("token"), deps.handoffKey);
      if (!claims || claims.k === "confirm") invalid(res, "invalid app step");
      else if (claims.host !== host) invalid(res, "host mismatch");
      else if (claims.t !== (await deps.lookup(host))) invalid(res, "tenant mismatch");
      else if (claims.k === "prepare") {
        if (!(await deps.claim(`prepare:${claims.jti}`))) invalid(res, "already prepared");
        else {
          const confirm = seal({ ...claims, k: "confirm", challenge: bind(res) }, deps.handoffKey);
          redirect(res, `${shared.origin}/auth/host?confirm=${confirm}`);
        }
      } else {
        const failure = await consume(req, res, claims.challenge, claims.jti);
        if (failure) invalid(res, failure);
        else {
          deps.signInApp(res, claims);
          redirect(res, hostReturnTo(claims.returnTo));
        }
      }
      return true;
    },

    async start(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
      const session = deps.session(req);
      if (url.searchParams.has("confirm")) {
        const claims = openHandoff(url.searchParams.get("confirm"), deps.handoffKey);
        if (!claims || claims.k !== "confirm") return invalid(res, "invalid confirmation");
        if (!session || session.appOnly || session.t !== claims.t) return invalid(res, "portal session mismatch");
        const failure = await consume(req, res, claims.jti, `confirm:${claims.jti}`);
        if (failure) return invalid(res, failure);
        return sendToApp(res, { ...claims, k: "app-handoff", sub: session.sub, name: session.name });
      }
      const to = url.searchParams.get("to") ?? "";
      const app = await target(to);
      if (!app) return deps.page(res, 400, deps.errorHtml("unknown app address"));
      if (!session || session.appOnly || session.t !== app.tenant) {
        deps.signOut(res);
        return redirect(res, `/auth/login?returnTo=${encodeURIComponent(`/auth/host?to=${encodeURIComponent(to)}`)}`);
      }
      const back = new URL(to);
      sendToApp(res, {
        k: "prepare",
        t: app.tenant,
        host: app.host,
        returnTo: hostReturnTo(`${back.pathname}${back.search}`),
        jti: bind(res),
        exp: Math.floor(Date.now() / 1000) + HANDOFF_TTL_S,
      });
    },
  };
}
