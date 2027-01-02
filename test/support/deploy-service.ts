import { mkdtempSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/api/app.ts";
import { createAclStore } from "../../src/acl/acl-store.ts";
import { createPostgresGrantStore } from "../../src/acl/postgres-grant-store.ts";
import { mintDeployGitAccess } from "../../src/deploy/access-token.ts";
import type { DeployProvider } from "../../src/deploy/deploy-provider.ts";
import { createDeployService, type DeployServiceDeps } from "../../src/deploy/deploy-service.ts";
import { createDeployStore } from "../../src/deploy/deploy-store.ts";
import { createPostgresDirectoryStore } from "../../src/directory/postgres-directory-store.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { createPostgresSessionStore } from "../../src/sessions/postgres-session-store.ts";
import { singleProcessDeps } from "./single-process.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./test-database.ts";

export const noopAuditLog = { record() {}, events: async () => [], tail: async () => [] };

export const stubDeployProvider = (port = 5000): DeployProvider => ({
  profile: { managedScaleToZero: false },
  apply: async () => ({ host: "127.0.0.1", port }),
  destroy: async () => {},
});

export function testDeployService(overrides: Partial<DeployServiceDeps> = {}) {
  const deployStore = overrides.deployStore ?? createDeployStore(testDeployBackings());
  const acl = overrides.acl ?? createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const deploy = createDeployService({
    ...singleProcessDeps(),
    provider: stubDeployProvider(),
    auditLog: noopAuditLog,
    deployDir: mkdtempSync(join(tmpdir(), "deploy-service-")),
    ...overrides,
    deployStore,
    acl,
  });
  return { deploy, deployStore, acl };
}

export function testDeployApp(upstreamPort: number, auditLog: DeployServiceDeps["auditLog"] = noopAuditLog) {
  const backings = testDeployBackings();
  const { deploy, acl } = testDeployService({
    deployStore: createDeployStore(backings),
    provider: stubDeployProvider(upstreamPort),
    auditLog,
  });
  return createApp({
    deploy,
    acl,
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
}

export function httpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

export async function deployGitUrl(
  secret: string,
  base: string,
  appId: string,
  permission: "read" | "write",
  principalId?: string,
): Promise<string> {
  const token = await mintDeployGitAccess(secret, {
    deploymentId: appId,
    permission,
    ...(principalId ? { principalId } : {}),
    exp: Date.now() + 60_000,
  });
  const url = new URL(`/v1/apps/${encodeURIComponent(appId)}/git`, base);
  url.username = "app";
  url.password = token;
  return url.toString();
}
