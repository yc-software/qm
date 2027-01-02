import type { ProcessSandbox, ProcessState, SandboxHandle } from "../sandbox/sandbox.ts";
import type { JobStarter, ProcessRecord, ProcessRegistry, ProcessStatus } from "../processes/process-registry.ts";
import type { ProcessCredentialFiles } from "../credentials/execute-files.ts";
import { pollProcess } from "../sandbox/process-poll.ts";
import { ProcessSessionGoneError, redactCommand } from "../sandbox/exec-process-session.ts";
import { CONFIG_DEFAULTS } from "../config.ts";
import { withCleanup } from "../util/errors.ts";
import { maskExecutionError } from "../security/secret-masking.ts";
import { SandboxAccessError } from "../sandbox/sandbox-resources.ts";

export interface BackgroundExecBrokerDeps {
  sandbox: ProcessSandbox;
  registry: ProcessRegistry;
  provisionSandbox?: (id: string) => Promise<SandboxHandle>;
  onExit?: (handle: SandboxHandle, processId: string) => Promise<void>;
  scopeId: string;
  sessionRef?: string;
  runId?: string;
  starter?: JobStarter;
  ttlMs?: number;
  ttlMaxMs?: number;
  pollMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
  assertComputerUsable?: (sandboxId: string | undefined) => Promise<void>;
}

export interface BackgroundStartResult {
  processId: string;
  output: string;
  cursor: number;
  status: ProcessState;
  reattached: boolean;
}

export interface BackgroundPollResult {
  processId: string;
  chunks: string;
  cursor: number;
  status: ProcessState;
}

export interface BackgroundStopResult {
  processId: string;
  status: ProcessState;
  stopped: boolean;
}

export interface BackgroundJobSummary {
  processId: string;
  command: string;
  purpose?: string;
  registryStatus: ProcessStatus;
  startedAt: number;
}

export interface BackgroundWriteResult {
  processId: string;
  bytes: number;
  status: ProcessState;
}

export interface BackgroundCredentials {
  env: Record<string, string>;
  mask: (text: string) => string;
  files?: ProcessCredentialFiles;
  release?: () => Promise<void>;
}

export interface BackgroundExecBroker {
  handleFor?(processId: string): Promise<SandboxHandle | null>;
  start(
    handle: SandboxHandle,
    command: string,
    purpose: string,
    ttlMs?: number,
    credentials?: BackgroundCredentials,
  ): Promise<BackgroundStartResult>;
  poll(
    handle: SandboxHandle,
    processId: string,
    opts?: { sinceCursor?: number; maxBytes?: number; waitMs?: number },
  ): Promise<BackgroundPollResult>;
  write(handle: SandboxHandle, processId: string, data: string): Promise<BackgroundWriteResult>;
  stop(handle: SandboxHandle, processId: string, signal?: string): Promise<BackgroundStopResult>;
  list(): Promise<BackgroundJobSummary[]>;
}

const DEFAULT_TTL_MS = CONFIG_DEFAULTS.backgroundJobTtlSec * 1000;
const DEFAULT_TTL_MAX_MS = CONFIG_DEFAULTS.backgroundJobTtlMaxSec * 1000;
const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_TERM_GRACE_MS = 2_000;
const DEFAULT_KILL_GRACE_MS = 1_000;
export const BACKGROUND_LIST_LIMIT = 50;

export function createBackgroundBroker(deps: BackgroundExecBrokerDeps): BackgroundExecBroker {
  const POLL_MS = deps.pollMs ?? 5_000;
  const defaultTtlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const maxTtlMs = deps.ttlMaxMs ?? DEFAULT_TTL_MAX_MS;
  const termGraceMs = deps.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  const exited = async (handle: SandboxHandle, processId: string, status: ProcessStatus = "exited") => {
    await deps.registry.markStatus(processId, status);
    await deps.onExit?.(handle, processId);
  };
  const assertSteerable = async (rec: ProcessRecord) => {
    if (deps.starter?.botActor !== true || !rec.credentialsPending) return;
    if ((await deps.registry.credentialFiles(rec.processId))?.sources.some((source) => source.writeback))
      throw new Error("a bot's turn can't send input to or stop a background job that saves a sign-in");
  };
  const ownedJob = async (processId: string) => {
    const rec = await deps.registry.get(processId);
    if (!rec || rec.scopeId !== deps.scopeId || rec.kind !== "background") throw new Error("no such background job");
    return rec;
  };
  const provision = (sandboxId: string) => {
    if (!deps.provisionSandbox) throw new Error("background job sandbox is unavailable");
    return deps.provisionSandbox(sandboxId);
  };
  const jobHandle = (rec: ProcessRecord, handle: SandboxHandle) =>
    rec.sandboxId && rec.sandboxId !== handle.resourceId ? provision(rec.sandboxId) : handle;
  return {
    async handleFor(processId) {
      const rec = await ownedJob(processId);
      if (!rec.sandboxId) throw new Error("this background job has no recorded computer and can no longer be reached");
      return provision(rec.sandboxId);
    },
    async start(handle, command, purpose, ttlMs, credentials): Promise<BackgroundStartResult> {
      if (!purpose?.trim()) throw new Error("background start requires a short purpose describing the job");
      const sandboxId = handle.resourceId;
      if (!sandboxId)
        throw new Error("background jobs need a lasting computer; this computer is discarded when the turn ends");
      purpose = redactCommand(purpose.replace(/\s+/g, " ").trim(), handle.env);
      const ttl = Math.min(ttlMs ?? defaultTtlMs, maxTtlMs);

      const normalized = `bg: ${command.replace(/\s+/g, " ").trim()}`;
      const redacted = redactCommand(normalized, handle.env);

      const runningId =
        redacted === normalized && !credentials && deps.starter
          ? await deps.registry.runningJobStartedBy(deps.starter, {
              scopeId: deps.scopeId,
              sandboxId,
              command: redacted,
            })
          : null;

      if (runningId) {
        await deps.assertComputerUsable?.(sandboxId);
        const read = await deps.sandbox
          .readProcess(handle, runningId, { sinceCursor: 0, maxBytes: DEFAULT_MAX_BYTES, waitMs: 0 })
          .catch(async (error: unknown) => {
            if (!(error instanceof ProcessSessionGoneError)) throw error;
            await deps.registry.delete(runningId);
            return null;
          });
        if (read?.status.state === "exited") await exited(handle, runningId);
        else if (read)
          return {
            processId: runningId,
            output: read.chunks,
            cursor: read.cursor,
            status: read.status,
            reattached: true,
          };
      }

      let processId: string;
      let launched = false;
      const mask = credentials?.mask ?? ((text: string) => text);
      try {
        const register = async (id: string): Promise<void> => {
          launched = true;
          await deps.registry.register({
            processId: id,
            scopeId: deps.scopeId,
            sandboxId,
            kind: "background",
            command: redacted,
            purpose,
            ttlMs: ttl,
            ...(deps.sessionRef ? { sessionRef: deps.sessionRef } : {}),
            ...(deps.runId ? { runId: deps.runId } : {}),
            ...(credentials?.files ? { credentialFiles: credentials.files } : {}),
          });
        };
        const startOptions = { env: { PYTHONUNBUFFERED: "1", ...credentials?.env } };
        if (deps.sandbox.startRegisteredProcess) {
          ({ processId } = await deps.sandbox.startRegisteredProcess(handle, command, register, startOptions));
        } else {
          ({ processId } = await deps.sandbox.startProcess(handle, command, startOptions));
          launched = true;
          await register(processId);
        }
        try {
          await deps.assertComputerUsable?.(sandboxId);
        } catch (error) {
          const startedProcessId = processId;
          return withCleanup(
            () => Promise.reject(error),
            async () => {
              await deps.sandbox.signalProcess(handle, startedProcessId, "KILL");
              await exited(handle, startedProcessId, "reaped");
            },
          );
        }

        const { output, cursor, status } = await pollProcess(deps.sandbox, handle, processId, {
          deadlineMs: POLL_MS,
        });
        if (status.state === "exited") await exited(handle, processId);
        return { processId, output: mask(output), cursor, status, reattached: false };
      } catch (error) {
        return withCleanup(
          () => Promise.reject(maskExecutionError(error, mask)),
          async () => {
            if (!launched) await credentials?.release?.();
          },
        );
      }
    },

    async poll(handle, processId, opts): Promise<BackgroundPollResult> {
      handle = await jobHandle(await ownedJob(processId), handle);
      const read = await deps.sandbox.readProcess(handle, processId, {
        sinceCursor: opts?.sinceCursor ?? 0,
        maxBytes: opts?.maxBytes ?? DEFAULT_MAX_BYTES,
        waitMs: opts?.waitMs ?? 0,
      });
      if (read.status.state === "exited") await exited(handle, processId);
      return { processId, chunks: read.chunks, cursor: read.cursor, status: read.status };
    },

    async write(handle, processId, data): Promise<BackgroundWriteResult> {
      const rec = await ownedJob(processId);
      await assertSteerable(rec);
      handle = await jobHandle(rec, handle);
      await deps.sandbox.writeStdin(handle, processId, data);
      const read = await deps.sandbox.readProcess(handle, processId, { sinceCursor: 0, maxBytes: 1, waitMs: 0 });
      if (read.status.state === "exited") await exited(handle, processId);
      return { processId, bytes: data.length, status: read.status };
    },

    async stop(handle, processId, signal = "TERM"): Promise<BackgroundStopResult> {
      const rec = await ownedJob(processId);
      await assertSteerable(rec);
      handle = await jobHandle(rec, handle);
      await deps.sandbox.signalProcess(handle, processId, signal);
      let { status } = await pollProcess(deps.sandbox, handle, processId, { deadlineMs: termGraceMs, collect: false });
      if (status.state !== "exited" && signal !== "KILL") {
        await deps.sandbox.signalProcess(handle, processId, "KILL");
        ({ status } = await pollProcess(deps.sandbox, handle, processId, { deadlineMs: killGraceMs, collect: false }));
      }
      if (status.state === "exited") await exited(handle, processId);
      return { processId, status, stopped: status.state === "exited" };
    },

    async list(): Promise<BackgroundJobSummary[]> {
      if (!deps.starter) throw new Error("listing background jobs needs the starting turn's tenant");
      const jobs = await deps.registry.backgroundJobsFor(
        deps.starter.tenant,
        { scopeId: deps.scopeId, sessionRef: deps.sessionRef },
        BACKGROUND_LIST_LIMIT + 1,
      );
      const sandboxIds = [...new Set(jobs.map((r) => r.sandboxId))];
      const usable = await Promise.all(
        sandboxIds.map((id) =>
          (deps.assertComputerUsable?.(id) ?? Promise.resolve()).then(
            () => true,
            (error: unknown) => {
              if (error instanceof SandboxAccessError) return false;
              throw error;
            },
          ),
        ),
      );
      return jobs
        .filter((r) => usable[sandboxIds.indexOf(r.sandboxId)])
        .map((r) => ({
          processId: r.processId,
          command: r.command,
          ...(r.purpose ? { purpose: r.purpose } : {}),
          registryStatus: r.status,
          startedAt: r.startedAt,
        }));
    },
  };
}
