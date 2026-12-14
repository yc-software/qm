import type { LoopServiceDeps } from "../../src/api/routes/loops.ts";
import { createLoopStore } from "../../src/loops/loop-store.ts";
import { createLoopItemLedger } from "../../src/loops/item-ledger.ts";
import { createLoopOutputStore } from "../../src/loops/output-store.ts";
import { createShipGrantStore } from "../../src/loops/ship-grant-store.ts";
import { createNoopAdvisoryLock } from "../../src/persistence/advisory-lock.ts";
import { createCronStore } from "../../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../../src/cron/fire-store.ts";
import { testConfigStore, testDatabaseUrl, testMap } from "./test-database.ts";

type FireService = LoopServiceDeps["fire"];

export function fakeFire(overrides: Partial<FireService> = {}): FireService {
  return {
    fire: async () => ({ status: "ok" as const }),
    shipOutput: async () => null,
    returnOutput: async () => null,
    sweepStale: async () => {},
    followUp: async () => null,
    itemAction: async () => ({ ok: true }),
    previewTriage: async () => [],
    ...overrides,
  };
}

export function loopServices(fire: FireService = fakeFire()): LoopServiceDeps {
  return {
    lock: createNoopAdvisoryLock(),
    store: createLoopStore(testMap()),
    items: createLoopItemLedger(testMap()),
    outputs: createLoopOutputStore(testMap()),
    grants: createShipGrantStore(testMap()),
    crons: createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) }),
    config: testConfigStore("org"),
    fire,
  };
}
