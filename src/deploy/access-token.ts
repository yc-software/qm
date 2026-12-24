import { createHmac } from "node:crypto";
import { mintSignedPayload, verifySignedPayload } from "../auth/signed-token.ts";
import { parseScopeId, type ScopeId } from "../types.ts";

export function viewerIdentityKey(secret: string, appId: string): string {
  return createHmac("sha256", secret).update(`viewer:${appId}`).digest("base64url");
}

export const RENDER_DEPLOY_PRINCIPAL_PREFIX = "render-deploy:";

export interface DeployGitAccess {
  deploymentId: string;
  permission: "read" | "write";
  principalId?: string;
  scopeId?: ScopeId;
  scopeVersion?: string;
  botActor?: true;
  publisherAuthority?: true;
  publisherRun?: { id: string; attempt: number };
  attestedRoomActor?: true;
  version: 1;
  exp: number;
}

export function mintDeployGitAccess(secret: string, access: Omit<DeployGitAccess, "version">): Promise<string> {
  return mintSignedPayload({ ...access, version: 1 }, secret);
}

export async function verifyDeployGitAccess(
  secret: string | string[],
  token: string,
  now = Date.now(),
): Promise<DeployGitAccess | null> {
  const access = (await verifySignedPayload(token, secret)) as DeployGitAccess | null;
  if (
    !access ||
    access.version !== 1 ||
    typeof access.deploymentId !== "string" ||
    (access.permission !== "read" && access.permission !== "write")
  )
    return null;
  if (access.principalId !== undefined && (typeof access.principalId !== "string" || !access.principalId)) return null;
  if (access.scopeId !== undefined) {
    if (typeof access.scopeId !== "string" || !access.principalId) return null;
    const { kind, ref } = parseScopeId(access.scopeId);
    if ((kind !== "channel" && kind !== "group") || !ref) return null;
  }
  if (
    access.scopeVersion !== undefined &&
    (typeof access.scopeVersion !== "string" || !access.scopeVersion || access.scopeId === undefined)
  )
    return null;
  if (
    access.publisherAuthority !== undefined &&
    (access.publisherAuthority !== true || !access.principalId || access.botActor || access.scopeId)
  )
    return null;
  if (
    access.publisherRun !== undefined &&
    (!access.publisherRun ||
      typeof access.publisherRun.id !== "string" ||
      !access.publisherRun.id ||
      !Number.isSafeInteger(access.publisherRun.attempt) ||
      access.publisherRun.attempt < 1 ||
      !access.principalId ||
      access.scopeId ||
      access.botActor ||
      access.publisherAuthority)
  )
    return null;
  if (access.botActor !== undefined && (access.botActor !== true || !access.principalId)) return null;
  if (
    access.attestedRoomActor !== undefined &&
    (access.attestedRoomActor !== true || access.botActor !== true || access.scopeId === undefined)
  )
    return null;
  if (typeof access.exp !== "number" || !Number.isFinite(access.exp) || now >= access.exp) return null;
  return access;
}
