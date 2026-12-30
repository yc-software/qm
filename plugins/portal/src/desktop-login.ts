import { createHash } from "node:crypto";
import { CompactEncrypt, compactDecrypt } from "jose";
import { isTenantId } from "../../chassis/src/tenant.ts";
import { open, safeEqual, seal } from "../../chassis/src/sealed.ts";
import { deriveKey, randomToken, validTrustedClaims, type SessionClaims } from "./session.ts";

export const DESKTOP_LAUNCH_SCRIPT = `window.location.href = document.getElementById("desktop-launch").href;`;
export const DESKTOP_LAUNCH_SCRIPT_HASH = `sha256-${createHash("sha256").update(DESKTOP_LAUNCH_SCRIPT).digest("base64")}`;

export function desktopChallenge(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

function sameIdentity(p: Record<string, unknown>, who: { sub: string; t?: string }): boolean {
  return (
    typeof p.sub === "string" &&
    p.sub.length > 0 &&
    safeEqual(p.sub, who.sub) &&
    (who.t === undefined ? p.t === undefined : typeof p.t === "string" && safeEqual(p.t, who.t))
  );
}

export function sealFreshSignIn(returnTo: string, who: { sub: string; t?: string }, key: Buffer, ttl: number): string {
  return seal(
    {
      k: "fresh-sign-in",
      returnTo,
      sub: who.sub,
      ...(typeof who.t === "string" ? { t: who.t } : {}),
      exp: Math.floor(Date.now() / 1000) + ttl,
    },
    key,
  );
}

export function freshSignInFor(
  token: string | null,
  who: { sub: string; t?: string },
  key: Buffer,
  returnTo: string,
): boolean {
  const p = open(token, key);
  return Boolean(
    p?.k === "fresh-sign-in" &&
    p.returnTo === returnTo &&
    sameIdentity(p, who) &&
    typeof p.exp === "number" &&
    p.exp > Date.now() / 1000,
  );
}

export function mintDesktopConfirm(
  session: SessionClaims,
  secret: string,
  origin: string,
  challenge: string,
  state: string,
  ttl: number,
  nowMs = Date.now(),
): string {
  if (session.appOnly) throw new Error("app-only sessions cannot sign in to the desktop");
  const now = Math.floor(nowMs / 1000);
  return seal(
    {
      k: "desktop-confirm",
      aud: origin,
      org: session.org,
      sub: session.sub,
      ...(typeof session.t === "string" ? { t: session.t } : {}),
      challenge,
      state,
      exp: Math.min(now + ttl, session.exp),
    },
    deriveKey(secret, "portal.desktop-confirm.v1"),
  );
}

export function openDesktopConfirm(
  token: string,
  session: SessionClaims,
  secret: string,
  origin: string,
  challenge: string,
  state: string,
  nowMs = Date.now(),
): "ok" | "expired" | "invalid" {
  if (session.appOnly || !token || token.length > 8192) return "invalid";
  const p = open(token, deriveKey(secret, "portal.desktop-confirm.v1"));
  if (
    !p ||
    p.k !== "desktop-confirm" ||
    p.aud !== origin ||
    p.org !== session.org ||
    !sameIdentity(p, session) ||
    typeof p.challenge !== "string" ||
    !safeEqual(p.challenge, challenge) ||
    typeof p.state !== "string" ||
    !safeEqual(p.state, state) ||
    typeof p.exp !== "number" ||
    !Number.isSafeInteger(p.exp)
  )
    return "invalid";
  return p.exp > Math.floor(nowMs / 1000) ? "ok" : "expired";
}

function encrypt(claims: object, key: Buffer) {
  return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .encrypt(key);
}

async function decrypt(token: string, key: Buffer): Promise<Record<string, unknown> | null> {
  try {
    const { plaintext } = await compactDecrypt(token, key, {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    const payload: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function desktopClaims(session: SessionClaims) {
  if (session.appOnly) throw new Error("app-only sessions cannot sign in to the desktop");
  return {
    sub: session.sub,
    org: session.org,
    name: session.name,
    t: session.t,
    auth: session.auth ?? session.iat,
    sessionExp: session.exp,
    jti: randomToken(18),
  };
}

export async function mintDesktopLogin(
  session: SessionClaims,
  secret: string,
  origin: string,
  challenge: string,
  state: string,
) {
  const now = Math.floor(Date.now() / 1000);
  return seal(
    {
      k: "desktop-login",
      aud: origin,
      ...desktopClaims(session),
      trusted: session.trustedSub
        ? await encrypt(
            { trustedSub: session.trustedSub, trustedEmail: session.trustedEmail },
            deriveKey(secret, "portal.desktop-trusted.v1"),
          )
        : undefined,
      challenge,
      state,
      iat: now,
      exp: Math.min(now + 120, session.exp),
    },
    deriveKey(secret, "portal.desktop-login.v1"),
  );
}

const DESKTOP_INSTALL_TTL_S = 900;

export async function mintDesktopInstall(session: SessionClaims, secret: string, origin: string, nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000);
  return encrypt(
    {
      k: "desktop-install",
      aud: origin,
      ...desktopClaims(session),
      trustedSub: session.trustedSub,
      trustedEmail: session.trustedEmail,
      iat: now,
      exp: Math.min(now + DESKTOP_INSTALL_TTL_S, session.exp),
    },
    deriveKey(secret, "portal.desktop-install.v1"),
  );
}

export async function openDesktopInstall(
  token: string,
  secret: string,
  origin: string,
  org: string,
  maxAge: number,
  nowMs = Date.now(),
) {
  if (!token || token.length > 8192) return null;
  const p = await decrypt(token, deriveKey(secret, "portal.desktop-install.v1"));
  return p?.k === "desktop-install" ? signedInFrom(p, origin, org, maxAge, DESKTOP_INSTALL_TTL_S, nowMs) : null;
}

export async function openDesktopLogin(
  code: string,
  verifier: string,
  state: string,
  secret: string,
  origin: string,
  org: string,
  maxAge: number,
  nowMs = Date.now(),
) {
  if (code.length > 8192 || !desktopChallenge(verifier) || !desktopChallenge(state)) return null;
  const p = open(code, deriveKey(secret, "portal.desktop-login.v1"));
  if (
    !p ||
    p.k !== "desktop-login" ||
    p.trustedSub !== undefined ||
    p.trustedEmail !== undefined ||
    typeof p.challenge !== "string" ||
    !desktopChallenge(p.challenge) ||
    typeof p.state !== "string" ||
    !safeEqual(state, p.state) ||
    !safeEqual(createHash("sha256").update(verifier).digest("base64url"), p.challenge)
  )
    return null;
  if (p.trusted !== undefined) {
    if (typeof p.trusted !== "string") return null;
    const trusted = await decrypt(p.trusted, deriveKey(secret, "portal.desktop-trusted.v1"));
    if (!trusted?.trustedSub) return null;
    p.trustedSub = trusted.trustedSub;
    p.trustedEmail = trusted.trustedEmail;
  }
  return signedInFrom(p, origin, org, maxAge, 120, nowMs);
}

function signedInFrom(
  p: Record<string, unknown>,
  origin: string,
  org: string,
  maxAge: number,
  ttl: number,
  nowMs: number,
) {
  const now = Math.floor(nowMs / 1000);
  if (
    !validTrustedClaims(p) ||
    p.appOnly !== undefined ||
    (p.t !== undefined && !isTenantId(p.t)) ||
    p.aud !== origin ||
    p.org !== org ||
    typeof p.sub !== "string" ||
    !p.sub ||
    typeof p.auth !== "number" ||
    !Number.isSafeInteger(p.auth) ||
    p.auth > now + 5 ||
    now >= p.auth + maxAge ||
    typeof p.sessionExp !== "number" ||
    !Number.isSafeInteger(p.sessionExp) ||
    p.sessionExp <= now ||
    typeof p.iat !== "number" ||
    !Number.isSafeInteger(p.iat) ||
    p.iat > now + 5 ||
    typeof p.exp !== "number" ||
    !Number.isSafeInteger(p.exp) ||
    p.exp <= now ||
    p.exp <= p.iat ||
    p.exp - p.iat > ttl ||
    typeof p.jti !== "string" ||
    !/^[a-f0-9]{36}$/.test(p.jti)
  )
    return null;
  const session: SessionClaims = {
    k: "session",
    sub: p.sub,
    trustedSub: p.trustedSub,
    trustedEmail: p.trustedEmail,
    org,
    auth: p.auth,
    iat: now,
    exp: p.sessionExp,
    ...(typeof p.name === "string" ? { name: p.name } : {}),
    ...(typeof p.t === "string" ? { t: p.t } : {}),
  };
  return { session, jti: p.jti, expiresAtMs: p.exp * 1000 };
}
