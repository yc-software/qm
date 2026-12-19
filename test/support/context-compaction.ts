import { swarmFixture } from "./swarm-fixture.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator } from "../../src/core/orchestrator.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { createAclStore } from "../../src/acl/acl-store.ts";
import { createResolutionService } from "../../src/resolution/resolution-service.ts";
import { createMemoryDurableByteStore } from "../../src/files/durable-byte-store.ts";
import { createRuntimeService } from "../../src/agent/runtime-control.ts";
import { createDeployStore } from "../../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../../src/deploy/deploy-service.ts";
import type { Agent } from "../../src/agent/agent.ts";
import type { SessionStore } from "../../src/sessions/session-store.ts";
import type { RunStore } from "../../src/runs/run-store.ts";
import type { TeamStore } from "../../src/teams/teams.ts";
import { type NewItem } from "../../src/sessions/items.ts";
import type { Sandbox } from "../../src/sandbox/sandbox.ts";
import { scopeId, type Conversation, type Principal } from "../../src/types.ts";
import { singleProcessDeps } from "./single-process.ts";
import { orchestratorTestDeps } from "./orchestrator-deps.ts";
import { createPostgresAuditLog } from "../../src/admin/postgres-audit-log.ts";
import { createPostgresErrorLog } from "../../src/admin/postgres-error-log.ts";
import { createPostgresFileArtifactStore } from "../../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../../src/memory/postgres-memory-service.ts";
import { createPostgresSessionStore } from "../../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl, testDeployBackings, testMap } from "./test-database.ts";
import { createPostgresGrantStore } from "../../src/acl/postgres-grant-store.ts";
import type { NonWebInput } from "./turn-extra.ts";

const ORG = "default-org";

export const actor: Principal = { id: "U1", type: "internal", teamIds: ["eng"] };

export const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };

export const PERSONAL = scopeId("personal", "U1");

export function fakeSandbox(): Sandbox {
  const unreached = () => {
    throw new Error("fakeSandbox: this turn must not touch the sandbox");
  };
  return {
    profile: {
      backend: "fake",
      writablePersistence: "snapshot_to_workspace",
      processSessions: false,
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

export function buildOrchestrator(
  agent: Agent,
  maxContextTokens?: number,
  {
    defaultTurnWallClockMs,
    swarm,
    teams,
    runs,
  }: {
    defaultTurnWallClockMs?: number;
    swarm?: Awaited<ReturnType<typeof swarmFixture>>;
    teams?: TeamStore;
    runs?: RunStore;
  } = {},
) {
  if (maxContextTokens !== undefined) agent.contextTokenBudget = () => maxContextTokens;
  const config = testConfigStore(ORG);
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const errors = createPostgresErrorLog(testDatabaseUrl());
  const sessions = swarm?.sessions ?? createPostgresSessionStore(testDatabaseUrl());
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(testDeployBackings()),
    provider: createDockerDeployProvider(),
    deployDir: join(tmpdir(), "cc-deploy"),
    auditLog,
    acl,
  });
  const orch = createOrchestrator({
    ...orchestratorTestDeps(),
    config,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    resolution: createResolutionService(ORG, config, acl),
    sessions,
    ...(runs ? { runs } : {}),
    files: createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore()),
    sandbox: swarm?.sandbox ?? fakeSandbox(),
    ...(swarm ? { swarms: swarm.service, sandboxResources: swarm.sandboxes } : {}),
    ...(teams ? { teams } : {}),
    auditLog,
    errors,
    agent,
    memory: createPostgresMemoryService(testDatabaseUrl()),
    deploy,
    acl,
    ...(defaultTurnWallClockMs !== undefined ? { defaultTurnWallClockMs } : {}),
    runtime: createRuntimeService(
      { config, baseModelDefault: "claude-sonnet-5" },
      { authorizesCapabilityScope: async () => true },
    ),
  });
  return { orch, sessions, errors, config };
}

export const user = (text: string): NewItem => ({ kind: "UserMessage", text });

export async function seed(sessions: SessionStore, items: NewItem[]): Promise<string> {
  const session = await sessions.getOrCreateByThread(conv.threadRef, "dm", PERSONAL);
  const writer = { sessionId: session.id };
  for (const item of items) await sessions.append(writer, item);
  return session.id;
}

export const turn = (text: string): NonWebInput => ({
  surface: "test",
  actor,
  conversation: conv,
  origin: { kind: "direct" },
  text,
});
