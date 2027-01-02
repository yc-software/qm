import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator, type OrchestratorInput } from "../../src/core/orchestrator.ts";
import type { OrchestratorDeps } from "../../src/core/orchestrator/types.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { createAclStore } from "../../src/acl/acl-store.ts";
import { createResolutionService } from "../../src/resolution/resolution-service.ts";
import { createMockAgent } from "./mock-agent.ts";
import { createDeployStore } from "../../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../../src/deploy/deploy-service.ts";
import { createMemoryDurableByteStore } from "../../src/files/durable-byte-store.ts";
import type { Sandbox } from "../../src/sandbox/sandbox.ts";
import { type ConnectorTokenStore } from "../../src/credentials/keychain.ts";
import { type SkillStore } from "../../src/skills/skill-store.ts";
import { type Conversation, type Principal } from "../../src/types.ts";
import { singleProcessDeps } from "./single-process.ts";
import { orchestratorTestDeps } from "./orchestrator-deps.ts";
import { createPostgresAuditLog } from "../../src/admin/postgres-audit-log.ts";
import { createPostgresFileArtifactStore } from "../../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../../src/memory/postgres-memory-service.ts";
import { createPostgresSessionStore } from "../../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl, testDeployBackings, testMap } from "./test-database.ts";
import { createPostgresGrantStore } from "../../src/acl/postgres-grant-store.ts";
import type { InputExtra } from "./turn-extra.ts";

export const ORG = "default-org";

export const actor: Principal = { id: "U1", type: "internal" };

export function fakeSandbox(): Sandbox {
  const unreached = () => {
    throw new Error("fakeSandbox: a conversational !sysprompt turn must not touch the sandbox");
  };
  return {
    profile: {
      backend: "fake",
      writablePersistence: "snapshot_to_workspace",
      processSessions: false,
      spec: { os: "Debian 12 (bookworm)", tools: ["git", "jq"], workdir: "/workspace", homeDir: "/root" },
    },
    provision: unreached as never,
    run: unreached as never,
    readFile: unreached as never,
    writeFile: unreached as never,
    writeFileBytes: unreached as never,
    readFileBytes: unreached as never,
    listDir: unreached as never,
    removeDir: unreached as never,
    teardown: unreached as never,
  };
}

export function readSandbox(): Sandbox {
  return {
    ...fakeSandbox(),
    provision: async () => ({ id: "read", rootDir: "/workspace" }),
    readFile: async () => null,
    teardown: async () => {},
  };
}

const connectorTokens = {
  listConnectorsByOwners: async () => new Map(),
  connectorAccessToken: async () => null,
  connectorTokenStatus: () => {
    throw new Error("connector tokens must not be swept when the status cache is fresh");
  },
} as unknown as ConnectorTokenStore;

const skills = {
  visibleFor: async () => [{ skill: { manifest: { name: "deploy", description: "Deploy the app" } }, shadowed: [] }],
} as unknown as SkillStore;

export function buildOrchestrator(extra: Partial<OrchestratorDeps> = {}) {
  const config = extra.config ?? testConfigStore(ORG);
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const memory = extra.memory ?? createPostgresMemoryService(testDatabaseUrl());
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(testDeployBackings()),
    provider: createDockerDeployProvider(),
    deployDir: join(tmpdir(), "spo-deploy"),
    auditLog,
    acl,
  });
  const sessions = extra.sessions ?? createPostgresSessionStore(testDatabaseUrl());
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const orchestrator = createOrchestrator({
    ...orchestratorTestDeps(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    resolution: createResolutionService(ORG, config, acl),
    sessions,
    files,
    sandbox: fakeSandbox(),
    auditLog,
    agent: createMockAgent(),
    memory,
    deploy,
    acl,
    config,
    skills,
    connectorTokens,
    resolveConnectorClient: async (provider) => {
      if (provider !== "google") throw new Error("not configured");
      return { id: "client", secret: "secret", clientRef: "test" };
    },
    signingSecret: "test-signing-secret",
    apiBaseUrl: "https://api.test",
    ...extra,
  });
  return { orchestrator, memory, config, sessions, files, auditLog, acl };
}

export const dm = (thread: string, text: string, extra: InputExtra = {}): OrchestratorInput => ({
  surface: "test",
  actor,
  conversation: { kind: "dm", threadRef: thread, audience: [actor] } as Conversation,
  text,
  ...extra,
  origin: extra.origin ?? { kind: "direct" },
});

export const channel = (threadRef: string): Conversation => ({
  kind: "channel",
  channelRef: "C1",
  threadRef,
  audience: [actor],
  publishMembers: [actor],
});
