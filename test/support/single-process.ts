import { createNoopAdvisoryLock } from "../../src/persistence/advisory-lock.ts";
import { createNoopLeaderLease } from "../../src/persistence/leader-lease.ts";
import { createMemoryBlobTransferStore } from "../../src/persistence/blob-transfer.ts";
import type { CommandApprovalGrant, PendingApprovalRecord } from "../../src/types.ts";
import type { PromptSnapshot } from "../../src/core/orchestrator/prompt-snapshot.ts";
import { testMap, testUsers } from "./test-database.ts";
import { createMemoryDeliveryStore } from "../../src/delivery/delivery-store.ts";
import { slackApprovalBatches } from "../../src/slack/approval-cards.ts";
import { createApprovalStore } from "../../src/surfaces/approval-store.ts";
import { createSurfaceRegistry } from "../../src/surfaces/registry.ts";
import { createSlackSurface } from "../../src/surfaces/slack/adapter.ts";

export const noCachedMessages = { readMessages: async () => [] };

export const testSurfaces = () =>
  createSurfaceRegistry({
    surfaces: [createSlackSurface({ deliveries: createMemoryDeliveryStore(), surfaceCache: noCachedMessages })],
  });

export const singleProcessDeps = () => ({
  advisoryLock: createNoopAdvisoryLock(),
  leaderLease: createNoopLeaderLease(),
  approvals: createApprovalStore(
    testMap<PendingApprovalRecord>(),
    createMemoryDeliveryStore(),
    {},
    {
      get: async () => null,
      getMany: async () => [],
      updateParticipantView: async () => {},
    },
    slackApprovalBatches,
  ),
  approvalGrants: testMap<CommandApprovalGrant>(),
  promptSnapshots: testMap<PromptSnapshot>(),
  blobTransfer: createMemoryBlobTransferStore(),
  surfaces: testSurfaces(),
  users: testUsers(),
});
