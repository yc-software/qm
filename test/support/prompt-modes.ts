import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator, type OrchestratorInput, type OrchestratorDeps } from "../../src/core/orchestrator.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { type OrgBranding } from "../../src/resolution/config-store.ts";
import { createAclStore } from "../../src/acl/acl-store.ts";
import { createResolutionService } from "../../src/resolution/resolution-service.ts";
import { createMockAgent } from "./mock-agent.ts";
import { createDeployStore } from "../../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../../src/deploy/deploy-service.ts";
import { createMemoryDurableByteStore } from "../../src/files/durable-byte-store.ts";
import type { Sandbox } from "../../src/sandbox/sandbox.ts";
import type { ConnectorTokenStore } from "../../src/credentials/keychain.ts";
import type { SkillStore } from "../../src/skills/skill-store.ts";
import { scopeId, type Conversation, type Principal } from "../../src/types.ts";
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

export const actor: Principal = { id: "U1", type: "internal", displayName: "Alice" };

function fakeSandbox(): Sandbox {
  const unreached = () => {
    throw new Error("fakeSandbox: a !sysprompt turn must not touch the sandbox");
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

const connectorTokens = {
  listConnectorsByOwners: async () => new Map(),
  connectorAccessToken: async () => null,
  connectorTokenStatus: () => {
    throw new Error("connector tokens must not be swept when the status cache is fresh");
  },
} as unknown as ConnectorTokenStore;

const skills = {
  visibleFor: async () => [],
} as unknown as SkillStore;

export async function buildOrchestrator(
  opts: {
    orgSoul?: string;
    sessionSyscalls?: OrchestratorDeps["sessionSyscalls"];
    featureFlags?: OrchestratorDeps["featureFlags"];
    scopeSoulFor?: { conversation: Conversation; soul: string };
    branding?: OrgBranding;
    brandingDefault?: OrgBranding;
    config?: ReturnType<typeof testConfigStore>;
    sessions?: OrchestratorDeps["sessions"];
  } = {},
) {
  const config = opts.config ?? testConfigStore(ORG);
  if (opts.orgSoul !== undefined) await config.setSoul(scopeId("org", ORG), opts.orgSoul);
  if (opts.branding) await config.setBranding(scopeId("org", ORG), opts.branding);

  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const memory = createPostgresMemoryService(testDatabaseUrl());
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(testDeployBackings()),
    provider: createDockerDeployProvider(),
    deployDir: join(tmpdir(), "pm-deploy"),
    auditLog,
    acl,
  });
  const resolution = createResolutionService(ORG, config, acl);

  if (opts.scopeSoulFor) {
    const scope = resolution.scopeFor(opts.scopeSoulFor.conversation, actor);
    await config.setSoul(scope, opts.scopeSoulFor.soul);
  }

  return createOrchestrator({
    ...orchestratorTestDeps(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    ...(opts.sessionSyscalls ? { sessionSyscalls: opts.sessionSyscalls } : {}),
    featureFlags: opts.featureFlags,
    autoPilot: { store: testMap(), ask: async () => undefined, credentialHost: async () => undefined },
    resolution,
    sessions: opts.sessions ?? createPostgresSessionStore(testDatabaseUrl()),
    files: createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore()),
    sandbox: fakeSandbox(),
    auditLog,
    agent: createMockAgent(),
    memory,
    deploy,
    acl,
    config,
    ...(opts.brandingDefault ? { brandingDefault: opts.brandingDefault } : {}),
    skills,
    connectorTokens,
    signingSecret: "test-signing-secret",
    apiBaseUrl: "https://api.test",
  });
}

export const dmConversation: Conversation = { kind: "dm", threadRef: "dm:U1:pm1", audience: [actor] };

export const channelConversation: Conversation = {
  kind: "channel",
  threadRef: "ch:C1:pm1",
  channelRef: "C1",
  audience: [actor],
};

export const slackDm = (text: string, extra: InputExtra = {}): OrchestratorInput => ({
  surface: "slack",
  actor,
  conversation: dmConversation,
  text,
  ...extra,
  origin: extra.origin ?? { kind: "direct" },
});

export const spineChannelTurn = (text: string, extra: InputExtra = {}): OrchestratorInput => ({
  surface: "slack",
  actor,
  conversation: channelConversation,
  text,
  surfaceTools: true,
  ...extra,
  origin: extra.origin ?? { kind: "direct" },
});

export async function sysprompt(
  orch: ReturnType<typeof createOrchestrator>,
  input: OrchestratorInput,
): Promise<string> {
  const res = await orch.handleTurn({ ...input, text: "!sysprompt" });
  assert.equal(res.status, "ok", (res as { reason?: string }).reason);
  const prompt = res.reply ?? "";
  assert.notEqual(prompt, "", "expected !sysprompt to echo the assembled system prompt as the reply");
  return prompt;
}
