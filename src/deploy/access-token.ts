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
  attestedRoomActor?: true;
  version: 1 | 2;
  exp: number;
}

export function mintDeployGitAccess(secret: string, access: Omit<DeployGitAccess, "version">): Promise<string> {
  return mintSignedPayload({ ...access, version: 2 }, secret);
}

export async function verifyDeployGitAccess(
  secret: string,
  token: string,
  now = Date.now(),
): Promise<DeployGitAccess | null> {
  const access = (await verifySignedPayload(token, secret)) as DeployGitAccess | null;
  if (
    !access ||
    (access.version !== 1 && access.version !== 2) ||
    typeof access.deploymentId !== "string" ||
    (access.permission !== "read" && access.permission !== "write")
  )
    return null;
  if (access.principalId !== undefined && (typeof access.principalId !== "string" || !access.principalId)) return null;
  if (
    access.version === 1 &&
    (access.permission !== "read" ||
      !access.principalId?.startsWith(RENDER_DEPLOY_PRINCIPAL_PREFIX) ||
      access.scopeId !== undefined ||
      access.scopeVersion !== undefined ||
      access.botActor !== undefined ||
      access.attestedRoomActor !== undefined)
  )
    return null;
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
  if (access.botActor !== undefined && (access.botActor !== true || !access.principalId)) return null;
  if (
    access.attestedRoomActor !== undefined &&
    (access.attestedRoomActor !== true || access.botActor !== true || access.scopeId === undefined)
  )
    return null;
  if (typeof access.exp !== "number" || !Number.isFinite(access.exp) || now >= access.exp) return null;
  return access;
}
