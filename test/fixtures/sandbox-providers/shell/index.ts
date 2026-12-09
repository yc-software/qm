import { execFile } from "node:child_process";
import {
  CapabilityUnsupportedError,
  createExecByteFiles,
  createExecFileOps,
  createExecProcessSessions,
  createExecSandboxBase,
  execFailureDetail,
  shq,
  type ExecResult,
  type Sandbox,
  type SandboxProvider,
} from "qm/sandbox-provider";

const provider: SandboxProvider = {
  id: "shell",
  build(ctx): Sandbox | undefined {
    const homeDir = ctx.env.SHELL_PROVIDER_HOME;
    if (!homeDir) return undefined;
    const actsAsCreator = ctx.env.SHELL_PROVIDER_ACTS_AS_CREATOR === "1";
    const exec = (_name: string, script: string, timeoutSec: number): Promise<ExecResult> =>
      new Promise((resolve) =>
        execFile(
          "sh",
          ["-c", script],
          { cwd: homeDir, env: { PATH: ctx.env.PATH, HOME: homeDir }, timeout: timeoutSec * 1000, maxBuffer: Infinity },
          (error, stdout, stderr) => {
            const exit = typeof error?.code === "number" ? error.code : undefined;
            resolve({
              stdout,
              stderr: error && exit === undefined ? stderr + error.message : stderr,
              code: error ? (exit ?? 124) : 0,
              timedOut: error?.killed === true,
            });
          },
        ),
      );
    const { writeAbsBytes, readAbsBytes } = createExecByteFiles("shell", exec);
    const base = createExecSandboxBase({
      label: "shell",
      prefix: "qm",
      homeDir,
      defaultTimeoutSec: ctx.defaultTimeoutSec,
      ...(actsAsCreator ? {} : { credentialPaths: ctx.credentialPaths }),
      deleteFailureCode: "shell_delete_failed",
      onError: ctx.onError,
      exec,
      writeAbsBytes,
      readAbsBytes,
      ensureResident: () => Promise.resolve({ coldStart: false }),
      isProvisioned: () => false,
      recreateScratch: () => Promise.reject(new CapabilityUnsupportedError("shell", "scratch computers")),
      deleteInstance: () => Promise.resolve(),
    });
    const processes = createExecProcessSessions({
      run: (handle, command, opts) =>
        exec(handle.id, command, opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : ctx.defaultTimeoutSec),
    });
    return {
      profile: {
        backend: "shell",
        writablePersistence: "provider_managed",
        processSessions: true,
        egressEnforcement: "none",
        ...(actsAsCreator ? { actsAsCreator } : {}),
        spec: { os: "The machine core runs on, through sh.", homeDir, workdir: base.workspaceDir },
      },
      ...processes,
      ...createExecFileOps({ label: "shell", exec, writeInline: writeAbsBytes }),
      provision: base.provision,
      run: base.run,
      writeFileBytes: base.writeFileBytes,
      writeFile: base.writeFile,
      readFileBytes: base.readFileBytes,
      readFile: base.readFile,
      teardown: base.teardown,
      destroyScope: async (scope) => {
        const removed = await exec(scope, `rm -rf ${shq(base.workspaceDir)}`, ctx.defaultTimeoutSec);
        if (removed.code !== 0)
          throw new Error(`shell delete ${scope}: ${execFailureDetail(removed, ctx.defaultTimeoutSec)}`);
      },
    };
  },
};

export default provider;
