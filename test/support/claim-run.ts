import type { Run, RunStore } from "../../src/runs/run-store.ts";
import { withTenant } from "../../src/tenants/context.ts";

export async function claimRun(runs: RunStore, runId: string, workerId: string, ttlMs: number): Promise<Run | null> {
  const claimed = await runs.claim(workerId, ttlMs, 1_000);
  for (const run of claimed)
    if (run.id !== runId) await withTenant(run.tenantId, () => runs.releaseLease(run.id, run.leaseToken ?? ""));
  return claimed.find((run) => run.id === runId) ?? null;
}
