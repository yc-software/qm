import { open, seal } from "./sealed.ts";
import { isTenantId } from "./tenant.ts";

export interface PortalIdentity {
  p: string;
  authenticatedAs?: string;
  n?: string;
  imp?: string;
  t?: string;
  exp: number;
}

export function mintPortalIdentity(claims: PortalIdentity, secret: string): string {
  return seal(claims, secret);
}

export function verifyPortalIdentity(token: string, secret: string, nowMs: number): PortalIdentity | null {
  const claims = open(token, secret) as PortalIdentity | null;
  if (!claims || typeof claims.p !== "string" || !claims.p || typeof claims.exp !== "number") return null;
  if (claims.authenticatedAs !== undefined && (typeof claims.authenticatedAs !== "string" || !claims.authenticatedAs))
    return null;
  if (claims.t !== undefined && !isTenantId(claims.t)) return null;
  if (nowMs > claims.exp) return null;
  return claims;
}

export const PORTAL_IDENTITY_HEADER = "x-portal-identity";
