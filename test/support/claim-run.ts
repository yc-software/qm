import type { Run, RunStore } from "../../src/runs/run-store.ts";
import { withTenant } from "../../src/tenants/context.ts";

export async function claimRun(runs: RunStore, runId: string, workerId: string, ttlMs: number): Promise<Run | null> {
  const passed: Run[] = [];
  let [run] = await runs.claim(workerId, ttlMs);
  for (; run && run.id !== runId; [run] = await runs.claim(workerId, ttlMs)) passed.push(run);
  for (const other of passed)
    await withTenant(other.tenantId, () => runs.releaseLease(other.id, other.leaseToken ?? ""));
  return run ?? null;
}
