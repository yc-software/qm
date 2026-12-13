import type { ProcessRecord } from "./process-registry.ts";
import { ProcessSessionGoneError } from "../sandbox/exec-process-session.ts";
import type { ProcessSandbox, SandboxHandle, StartProcessOptions, TeardownOptions } from "../sandbox/sandbox.ts";
import { swallowAs } from "../util/errors.ts";

type RecordedProcess = Pick<ProcessRecord, "processId" | "scopeId" | "sandboxId">;

export interface ProcessOutput {
  chunk: string;
  cursor: number;
  state: "running" | "exited";
  exitCode?: number;
}

export async function withProcessSandbox<T>(
  sandbox: ProcessSandbox,
  rec: Omit<RecordedProcess, "processId">,
  use: (handle: SandboxHandle) => Promise<T>,
  release: TeardownOptions = { keepWarm: true },
): Promise<T> {
  const handle = await sandbox.provision(rec.scopeId, rec.sandboxId ? { sandboxId: rec.sandboxId } : undefined);
  try {
    return await use(handle);
  } finally {
    await sandbox.teardown(handle, release).catch(swallowAs("processes: release process sandbox", undefined));
  }
}

export function readProcessOutput(
  sandbox: ProcessSandbox,
  rec: RecordedProcess,
  sinceCursor: number,
  waitMs = 0,
  release?: TeardownOptions,
): Promise<ProcessOutput> {
  return withProcessSandbox(
    sandbox,
    rec,
    async (handle) => {
      try {
        const read = await sandbox.readProcess(handle, rec.processId, { sinceCursor, maxBytes: 65_536, waitMs });
        return {
          chunk: read.chunks,
          cursor: read.cursor,
          state: read.status.state,
          ...(read.status.state === "exited" ? { exitCode: read.status.code } : {}),
        };
      } catch (e) {
        if (e instanceof ProcessSessionGoneError) return { chunk: "", cursor: sinceCursor, state: "exited" };
        throw e;
      }
    },
    release,
  );
}

export async function startRegisteredProcess(
  sandbox: ProcessSandbox,
  handle: SandboxHandle,
  command: string,
  register: (processId: string) => Promise<void>,
  opts?: StartProcessOptions,
): Promise<{ processId: string }> {
  if (sandbox.startRegisteredProcess) return sandbox.startRegisteredProcess(handle, command, register, opts);
  const started = await sandbox.startProcess(handle, command, opts);
  await register(started.processId);
  return started;
}
