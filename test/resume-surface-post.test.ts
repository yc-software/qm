import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator, type OrchestratorInput } from "../src/core/orchestrator.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createResolutionService } from "../src/resolution/resolution-service.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import type { Agent } from "../src/agent/agent.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import type { DeliveryStore } from "../src/delivery/delivery-store.ts";
import type { Principal } from "../src/types.ts";
import type { NewItem } from "../src/sessions/items.ts";
import { fakeSandbox } from "./support/context-compaction.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { orchestratorTestDeps } from "./support/orchestrator-deps.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { randomUUID } from "node:crypto";
import { testConfigStore, testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";

const ORG = "default-org";
const actor: Principal = { id: "U1", type: "internal" };

function buildOrchestrator(
  agent: Agent,
  sessions: ReturnType<typeof createPostgresSessionStore>,
  deliveries: DeliveryStore,
) {
  const config = testConfigStore(ORG);
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(testDeployBackings()),
    provider: createDockerDeployProvider(),
    deployDir: join(tmpdir(), "rsp-deploy"),
    auditLog,
    acl,
  });
  return createOrchestrator({
    ...orchestratorTestDeps(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    resolution: createResolutionService(ORG, config, acl),
    config,
    sessions,
    files: createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore()),
    sandbox: fakeSandbox(),
    auditLog,
    agent,
    memory: createPostgresMemoryService(testDatabaseUrl()),
    deliveries,
    memoryStrategy: {},
    deploy,
    acl,
  });
}

async function resume(input: Partial<OrchestratorInput>, seed: NewItem[], emits: NewItem[]) {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const deliveries = createMemoryDeliveryStore();
  const agent: Agent = {
    ...createMockAgent(),
    runTurn: async (turn) => {
      for (const entry of emits) await turn.emit(entry);
      return { reply: emits.at(-1)!.text! };
    },
  };
  const { kind, threadRef } = input.conversation!;
  const session = await sessions.getOrCreateByThread(threadRef, kind, kind === "dm" ? "personal:U1" : "channel:C1");
  const runId = randomUUID();
  const seeded = await sessions.appendMany({ sessionId: session.id, turnId: runId }, seed);
  const turn = { actor, origin: { kind: "direct" }, text: seed[0]!.text, attempt: 2, runId, ...input };
  const result = await buildOrchestrator(agent, sessions, deliveries).handleTurn(turn as OrchestratorInput);
  return { result, deliveries, seeded, items: await sessions.getItems(session.id) };
}

test("a resumed turn whose dead attempt already posted does not post its closing text again", async () => {
  const conversation = { kind: "channel" as const, threadRef: "ch:C1:100.1", channelRef: "C1", audience: [actor] };
  const { result, deliveries } = await resume(
    { surface: "slack", conversation, deliveryTarget: "slack:C1:100.1", surfaceTools: true, addressed: true },
    [
      { kind: "UserMessage", text: "run it and tell me the output" },
      { kind: "ToolCall", tool: "slack", callId: "p1", body: { action: "post", text: "Output: ok" } },
      { kind: "ToolResult", tool: "slack", callId: "p1", text: "[sent]", body: { action: "post", ok: true } },
    ],
    [{ kind: "AgentMessage", text: "Done, it printed ok." }],
  );
  assert.notEqual(result.status, "error");
  assert.deepEqual(await deliveries.pending("slack"), []);
});

test("a resumed web turn's reply replaces the progress notes its dead attempt posted", async () => {
  const threadRef = `web:U1:${randomUUID()}`;
  const { seeded, items } = await resume(
    { surface: "web", conversation: { kind: "dm", threadRef, audience: [actor] }, origin: { kind: "human" } },
    [
      { kind: "UserMessage", text: "build it", body: { speakerId: "U1" } },
      { kind: "AgentMessage", variant: "narration", text: "Mapping the code first." },
    ],
    [
      { kind: "AgentMessage", variant: "narration", text: "Now writing the tests." },
      { kind: "AgentMessage", text: "All done." },
    ],
  );
  assert.deepEqual(items.at(-1)!.body.supersedes, [seeded[1]!.seq, items.at(-2)!.seq]);
});
