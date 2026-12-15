import { test } from "node:test";
import { testTenant } from "./support/test-tenant.ts";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator } from "../src/core/orchestrator.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createResolutionService } from "../src/resolution/resolution-service.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import type { Agent, DetectInput, SessionRoute } from "../src/agent/agent.ts";
import { renderDetectPrompt } from "../src/agent/utility-prompts.ts";
import { resolveRuntimeChoice, withResolvedRuntime } from "../src/agent/runtime-choice.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import type { Conversation, Principal } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { orchestratorTestDeps } from "./support/orchestrator-deps.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { createPostgresErrorLog } from "../src/admin/postgres-error-log.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";

const actor: Principal = { id: "U1", type: "internal" };

test("a persona app's ambient check knows it is that persona, runs on the scope's model, and fails silent and logged", async () => {
  const base = createMockAgent();
  let detected: DetectInput | undefined;
  const detector: Agent = {
    ...base,
    runTurn: async () => assert.fail("unexpected agent turn"),
    shouldRespond: async (detect) => {
      if (detect.message === "thanks") return { respond: false, reactions: ["wave"] };
      if (detect.message === "all set") return { respond: false };
      detected = detect;
      throw new Error("401 invalid x-api-key");
    },
  };
  const config = testConfigStore("default-org");
  await config.setRuntimeSelection("channel:C1", { modelId: "claude-sonnet-5" });
  const resolve = (route: SessionRoute) =>
    resolveRuntimeChoice(config, "org:default-org", route.scopeLabel!, { modelId: "claude-opus-4-8" }, route.runtime);
  const agent = withResolvedRuntime(detector, resolve, resolve);
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const errors = createPostgresErrorLog(testDatabaseUrl());
  const orch = createOrchestrator({
    ...orchestratorTestDeps(),
    skillsReady: async () => assert.fail("unexpected skill preparation"),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    resolution: createResolutionService("default-org", config, acl),
    config,
    sessions: createPostgresSessionStore(testDatabaseUrl()),
    files: createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore()),
    sandbox: {
      profile: { backend: "fake", writablePersistence: "snapshot_to_workspace", processSessions: false },
    } as Sandbox,
    auditLog,
    errors,
    agent,
    personas: {
      forTurn: async () => ({ persona: { name: "Onboarder", description: "", instructions: "" }, scope: "persona:p" }),
      startOnDefaultModel: async (session: unknown) => session,
    } as never,
    memory: createPostgresMemoryService(testDatabaseUrl()),
    deploy: createDeployService({
      ...singleProcessDeps(),
      deployStore: createDeployStore(testDeployBackings()),
      provider: createDockerDeployProvider(),
      deployDir: join(tmpdir(), "rdf-deploy"),
      auditLog,
      acl,
    }),
    acl,
  });

  const turn = (text: string) =>
    orch.handleTurn({
      surface: "slack",
      actor,
      conversation: { kind: "channel", threadRef: "ch:C1:200.1", channelRef: "C1", audience: [actor] } as Conversation,
      origin: { kind: "ambient" },
      personaId: "p-onboarder",
      gatewayContext: { botHandle: "onboarder-app" },
      detectContext: "U2: @onboarder-app the deploy is stuck",
      text,
    });

  const result = await turn("anyone know why?");
  assert.equal(result.status, "silent");
  assert.equal(detected?.runtime?.modelId, "claude-sonnet-5");
  assert.ok(renderDetectPrompt(detected!).includes("Onboarder (@onboarder-app)"));
  const [failure] = await errors.list(testTenant, { sessionId: result.sessionId! });
  assert.deepEqual(
    { category: failure?.category, code: failure?.code, message: failure?.message },
    { category: "turn", code: "detection_failed", message: "401 invalid x-api-key" },
  );
  const silent = (await auditLog.events(testTenant)).find((e) => e.action === "turn.silent");
  assert.equal(silent?.detail, "detection failed: 401 invalid x-api-key");
  assert.equal((await turn("all set")).status, "silent");
  assert.deepEqual(await turn("thanks"), { status: "react", reactions: ["wave"], sessionId: result.sessionId });
});
