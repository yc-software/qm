import type { ReviewRecord } from "../../src/auto-pilot/review.ts";
import { emptyDeploymentLayer } from "../../src/deployment/load-layer.ts";
import { createMcpServerStore } from "../../src/mcp/mcp-server-store.ts";
import { deriveConnectorKey } from "../../src/connectors/connector-client-store.ts";
import { createMcpToolService } from "../../src/mcp/mcp-tool-service.ts";
import { createPostgresErrorLog } from "../../src/admin/postgres-error-log.ts";
import { createMemoryDeliveryStore } from "../../src/delivery/delivery-store.ts";
import { createPostgresDirectoryStore } from "../../src/directory/postgres-directory-store.ts";
import { createMemoryDurableByteStore } from "../../src/files/durable-byte-store.ts";
import { createPostgresRunActivityStore } from "../../src/runs/postgres-run-activity-store.ts";
import { createPostgresRunSignalStore } from "../../src/runs/postgres-run-signal-store.ts";
import { createPostgresRunStore } from "../../src/runs/postgres-run-store.ts";
import type { SessionStateEvent } from "../../src/runs/session-state-bus.ts";
import { createTurnStream } from "../../src/runs/turn-stream.ts";
import { createSessionMailbox, type SessionMessage } from "../../src/sessions/session-mailbox.ts";
import { createPostgresSessionStore } from "../../src/sessions/postgres-session-store.ts";
import { createPostgresToolOutputStore } from "../../src/sessions/tool-output.ts";
import type { PersistedUiState } from "../../src/surfaces/ui-state.ts";
import { createAdmittedWork } from "../../src/util/admitted-work.ts";
import { createMemoryEventBus } from "../../src/util/event-bus.ts";
import { testSessionSyscalls } from "./session-syscalls.ts";
import { singleProcessDeps } from "./single-process.ts";
import { testConfig } from "./test-config.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap, testPgPool } from "./test-database.ts";

const mcpKey = deriveConnectorKey("mcp-test-encryption-key");

export const orchestratorTestDeps = () => {
  const config = testConfig();
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  return {
    ...singleProcessDeps(),
    errors: createPostgresErrorLog(testDatabaseUrl()),
    signals,
    turnStream: createTurnStream(),
    deliveries: createMemoryDeliveryStore(),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    toolOutput: createPostgresToolOutputStore({ pool: testPgPool(), bytesFor: () => createMemoryDurableByteStore() }),
    defaultTurnWallClockMs: config.turnWallClockMs,
    execTimeoutMs: config.execTimeoutDefaultMs,
    execTimeoutCeilingMs: config.execTimeoutMaxMs,
    backgroundJobTtlMs: config.backgroundJobTtlMs,
    backgroundJobTtlMaxMs: config.backgroundJobTtlMaxMs,
    approvalSummaryTimeoutMs: config.approvalSummaryTimeoutMs,
    admittedWork: createAdmittedWork(),
    refreshModels: async () => {},
    resolveSessionRuntime: async () => ({ modelId: "" }),
    sessionStateBus: createMemoryEventBus<SessionStateEvent>("session-state"),
    uiState: testMap<PersistedUiState>(),
    runs,
    runActivity: createPostgresRunActivityStore(testDatabaseUrl()),
    autoPilot: { store: testMap<ReviewRecord>(), ask: async () => undefined },
    mcp: createMcpToolService({ servers: createMcpServerStore(testMap(), mcpKey) }),
    skillsReady: async () => {},
    deploymentLayer: emptyDeploymentLayer(),
    sessionSyscalls: testSessionSyscalls({
      sessions: createPostgresSessionStore(testDatabaseUrl()),
      runs,
      mailbox: createSessionMailbox(testMap<SessionMessage>()),
      signals,
      steerRun: async (run, signal) => ({ sent: Boolean(await signals.send(run.id, signal)) }),
      maxAttempts: 3,
      advisoryLock: testAdvisoryLock(),
    }),
  };
};
