import { createHash } from "node:crypto";
import { TRUSTED_SUBJECT_PREFIX } from "./principal-id.ts";
import { open, seal } from "./sealed.ts";
import { isTenantId } from "./tenant.ts";

export function issuerHash(issuer: string): string {
  return createHash("sha256").update(issuer).digest("hex");
}

export function trustedPrincipalPrefix(issuer: string): string {
  return `${TRUSTED_SUBJECT_PREFIX}${issuerHash(issuer)}:`;
}

export function encodeTrustedPrincipal(issuer: string, subject: string): string | undefined {
  if (!subject || subject.length > 255 || Buffer.from(subject).toString("utf8") !== subject) return undefined;
  return `${trustedPrincipalPrefix(issuer)}${Buffer.from(subject).toString("base64url")}`;
}

export function isTrustedPrincipalForIssuer(issuer: string, principal: string): boolean {
  const subject = Buffer.from(principal.slice(principal.lastIndexOf(":") + 1), "base64url").toString("utf8");
  return encodeTrustedPrincipal(issuer, subject) === principal;
}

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
