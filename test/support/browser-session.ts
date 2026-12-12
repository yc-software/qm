import { deriveKey, seal } from "../../plugins/portal/src/session.ts";
import { signedHeaders } from "../../plugins/chassis/src/core-client.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../../plugins/chassis/src/portal-identity.ts";

const SECRET = "test-browser-session-secret-0123456789abcdef";

export const browserSessionDeps = {
  portalSession: { secret: SECRET, maxAgeSeconds: 3600 },
  portalUrl: "https://qm.test",
};

export function browserSessionCookie(sub: string, extra: Record<string, unknown> = {}): string {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { k: "session", sid: "s1", sub, org: "default-org", iat, exp: iat + 3600, ...extra };
  return `portal_session=${encodeURIComponent(seal(claims, deriveKey(SECRET, "portal.session.v1")))}`;
}

export function browserImpersonationCookie(actor: string, target: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { k: "impersonate", actor, sid: "s1", target, org: "default-org", iat, exp: iat + 600 };
  return `portal_impersonate=${encodeURIComponent(seal(claims, deriveKey(SECRET, "portal.impersonate.v1")))}`;
}

export function signedPortalHeaders(
  secret: string,
  pathWithQuery: string,
  principalId?: string,
  imp?: string,
): Record<string, string> {
  return {
    ...signedHeaders(secret, "GET", pathWithQuery),
    ...(principalId
      ? {
          [PORTAL_IDENTITY_HEADER]: mintPortalIdentity(
            { p: principalId, ...(imp ? { imp } : {}), exp: Date.now() + 60_000 },
            secret,
          ),
        }
      : {}),
  };
}
