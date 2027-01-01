import type { ProcessSandbox, ProcessSession, SandboxHandle } from "../sandbox/sandbox.ts";
import type { ProcessRecord, ProcessRegistry } from "./process-registry.ts";

export async function markEnded(
  registry: Pick<ProcessRegistry, "markStatus">,
  running: readonly ProcessRecord[],
  found: readonly ProcessSession[],
): Promise<string[]> {
  const alive = new Set(found.filter((s) => s.status.state !== "exited").map((s) => s.processId));
  const ended = running.map((r) => r.processId).filter((id) => !alive.has(id));
  for (const id of ended) await registry.markStatus(id, "exited");
  return ended;
}

export async function reconcileProcesses(
  sandbox: ProcessSandbox,
  handle: SandboxHandle,
  registry: ProcessRegistry,
  scopeId: string,
  onExit?: (handle: SandboxHandle, processId: string) => Promise<void>,
): Promise<void> {
  const records = (await registry.listByScope(scopeId)).filter((r) => r.sandboxId === handle.resourceId);
  const running = records.filter((r) => r.status === "running");
  const finished = records.filter((r) => r.status !== "running" && r.credentialsPending).map((r) => r.processId);
  if (running.length) finished.push(...(await markEnded(registry, running, await sandbox.listProcesses(handle))));
  if (!onExit) return;
  const failures: unknown[] = [];
  for (const processId of finished) await onExit(handle, processId).catch((error) => failures.push(error));
  if (failures.length) throw new AggregateError(failures, "Could not finish exited background jobs");
}
