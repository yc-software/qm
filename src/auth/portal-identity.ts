import { isTenantId } from "../tenants/context.ts";
import { mintSignedPayload, verifySignedPayload } from "./signed-token.ts";

export interface PortalIdentity {
  p: string;
  authenticatedAs?: string;
  trustedSubject?: string;
  n?: string;
  imp?: string;
  t?: string;
  exp: number;
}

export const PORTAL_IDENTITY_HEADER = "x-portal-identity";

export function mintPortalIdentity(claims: PortalIdentity, secret: string): Promise<string> {
  return mintSignedPayload(claims, secret);
}

export async function verifyPortalIdentity(
  token: string,
  secret: string,
  nowMs: number,
): Promise<PortalIdentity | null> {
  const claims = (await verifySignedPayload(token, secret)) as PortalIdentity | null;
  if (!claims || typeof claims.p !== "string" || !claims.p || typeof claims.exp !== "number") return null;
  if (claims.authenticatedAs !== undefined && (typeof claims.authenticatedAs !== "string" || !claims.authenticatedAs))
    return null;
  if (claims.t !== undefined && !isTenantId(claims.t)) return null;
  if (nowMs > claims.exp) return null;
  delete claims.trustedSubject;
  return claims;
}
