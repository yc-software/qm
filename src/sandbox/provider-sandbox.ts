import { ephemeralCredLinkPaths, type CredentialPathSpec } from "../credentials/resident-paths.ts";
import { attestedActorHeaders, attestedPerson } from "../directory/person.ts";
import { fetchWithRetry, sleep } from "../util/async.ts";
import { errMessage, withRequestId } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { execDetached } from "./exec-detached.ts";
import {
  createBackendBlobStaging,
  createExecByteFiles,
  createExecExport,
  createExecFileOps,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import { createExecProcessSessions } from "./exec-process-session.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import type { SandboxProviderConfig } from "./sandbox-provider-config.ts";
import { CapabilityUnsupportedError, type AgentComputerProfile, type ExecResult, type Sandbox } from "./sandbox.ts";

const NAME_PREFIX = "qm";
const REQUEST_GRACE_MS = 60_000;
const ENSURE_REQUEST_MS = 60_000;
const ENSURE_REPEAT_MS = 1_000;
const ENSURE_DEADLINE_MS = 15 * 60_000;
const DELETE_REQUEST_MS = 120_000;

type Op = "ensure" | "exec" | "delete";

export interface ProviderSandboxOptions extends BlobStagingOptions {
  provider: SandboxProviderConfig;
  creatorOf(backingScopeId: string): Promise<string | undefined>;
  defaultTimeoutSec: number;
  credentialPaths: CredentialPathSpec[];
  fetchImpl?: typeof fetch;
  onError?(e: { category: string; code: string; message: string; scopeLabel?: string }): void;
}

export function createProviderSandbox(opts: ProviderSandboxOptions): Sandbox {
  const { id, url, token, homeDir, actsAsCreator, maxExecSec } = opts.provider;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const actors = new Map<string, Record<string, string>>();

  async function attest(name: string, backingScopeId: string): Promise<void> {
    const creator = await opts.creatorOf(backingScopeId);
    if (!creator) throw new Error(`${id} ${name}: no sandbox record names who created this computer`);
    actors.set(name, attestedActorHeaders(attestedPerson(creator, `sandbox provider ${id}`)));
  }

  async function call(op: Op, name: string, body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const actor = actors.get(name);
    if (!actor) throw new Error(`${id} ${op} ${name}: no sandbox record names who created this computer`);
    const send = (signal: AbortSignal): Promise<Response> =>
      fetchImpl(`${url}/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...actor },
        body: JSON.stringify({ name, ...body }),
        redirect: "error",
        signal,
      });
    const sent =
      op === "exec" ? send(AbortSignal.timeout(timeoutMs)) : fetchWithRetry(send, "idempotent", { timeoutMs });
    const res = await sent.catch((cause: unknown) => {
      throw new Error(`${id} ${op} ${name}: no answer from the provider: ${errMessage(cause)}`, { cause });
    });
    const text = await res.text();
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (res.ok && answer && typeof answer === "object") return answer;
    const error = (answer as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    if (!res.ok && typeof error?.code === "string" && typeof error.message === "string")
      throw new Error(`${id} ${op} failed (${error.code}): ${error.message}`);
    throw new Error(withRequestId(`${id} ${op} ${name}: unexpected answer: http ${res.status} ${text}`, res.headers));
  }

  async function ensure(name: string, onStatus?: (text: string) => void): Promise<{ coldStart: boolean }> {
    const deadline = Date.now() + ENSURE_DEADLINE_MS;
    for (;;) {
      const answer = (await call("ensure", name, {}, ENSURE_REQUEST_MS)) as {
        state?: unknown;
        coldStart?: unknown;
        detail?: unknown;
      };
      if (answer.state === "ready") return { coldStart: answer.coldStart === true };
      if (answer.state !== "starting")
        throw new Error(`${id} ensure ${name}: unexpected answer: ${JSON.stringify(answer)}`);
      const detail = typeof answer.detail === "string" ? answer.detail : "";
      if (detail) onStatus?.(detail);
      if (Date.now() > deadline)
        throw new Error(
          `${id} ensure ${name}: still starting after ${ENSURE_DEADLINE_MS / 60_000} minutes${detail ? `: ${detail}` : ""}`,
        );
      await sleep(ENSURE_REPEAT_MS);
    }
  }

  async function post(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const answer = (await call("exec", name, { script, timeoutSec }, timeoutSec * 1000 + REQUEST_GRACE_MS)) as Partial<
      Record<keyof ExecResult, unknown>
    >;
    const { stdout, stderr, code, timedOut } = answer;
    if (typeof stdout !== "string" || typeof stderr !== "string" || typeof code !== "number")
      throw new Error(`${id} exec ${name}: unexpected answer: ${JSON.stringify(answer)}`);
    return { stdout, stderr, code, timedOut: timedOut === true };
  }

  async function exec(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    if (!maxExecSec || timeoutSec <= maxExecSec) return post(name, script, timeoutSec);
    const brief = (target: string, step: string, stepSec: number): Promise<ExecResult> =>
      post(target, step, Math.min(stepSec, maxExecSec));
    const guarded = `timeout -k 5 ${timeoutSec} bash -c ${shq(script)}`;
    const r = await execDetached(id, brief, homeDir, name, guarded, timeoutSec);
    return { ...r, timedOut: r.code === 124 };
  }

  const drop = async (name: string): Promise<void> => {
    await call("delete", name, {}, DELETE_REQUEST_MS);
    actors.delete(name);
  };

  const { writeAbsBytes, readAbsBytes } = createExecByteFiles(id, exec);

  const base = createExecSandboxBase({
    label: id,
    prefix: NAME_PREFIX,
    homeDir,
    defaultTimeoutSec: opts.defaultTimeoutSec,
    ...(actsAsCreator ? {} : { credentialPaths: opts.credentialPaths }),
    deleteFailureCode: "provider_delete_failed",
    onError: opts.onError,
    exec,
    writeAbsBytes,
    readAbsBytes,
    async ensureResident(name, onStatus) {
      await attest(name, base.scopeFor(name) ?? "");
      return ensure(name, onStatus);
    },
    isProvisioned: () => false,
    recreateScratch: () =>
      Promise.reject(new Error(`${id} serves only named sandbox computers, never a scratch computer`)),
    deleteInstance: drop,
  });

  const profile: AgentComputerProfile = {
    backend: id,
    writablePersistence: "provider_managed",
    processSessions: true,
    egressEnforcement: "none",
    ...(actsAsCreator ? { actsAsCreator } : {}),
    spec: {
      os: actsAsCreator
        ? `Machine from this deployment's own ${id} provider. It acts as the person who created it, with their own logins: only they can make or use one, from their own private conversation, by sandbox_id and without credentials.`
        : `Machine from this deployment's own ${id} provider.`,
      homeDir,
      workdir: base.workspaceDir,
    },
  };

  const workspaceExport = createExecExport({
    label: id,
    exec,
    readAbsBytes,
    defaultHomeDir: homeDir,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths).map(({ rel }) => rel),
  });

  const processes = createExecProcessSessions({
    run: (handle, command, execOpts) =>
      exec(handle.id, command, execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : opts.defaultTimeoutSec),
  });

  return {
    profile,
    startProcess: processes.startProcess,
    readProcess: processes.readProcess,
    writeStdin: processes.writeStdin,
    signalProcess: processes.signalProcess,
    listProcesses: processes.listProcesses,
    ...createExecFileOps({ label: id, exec, writeInline: writeAbsBytes }),
    ...createBackendBlobStaging(id, exec, opts),
    provision: base.provision,
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,
    exportFiles(handle, exportOpts) {
      if (!exportOpts?.include?.every((area) => area === "workspace"))
        throw new CapabilityUnsupportedError(id, "exporting files outside the workspace");
      return workspaceExport.exportFiles(handle, exportOpts);
    },
    teardown: base.teardown,
    destroyScope: (scopeId) =>
      base.provisionQueue(scopeId, async () => {
        const name = sandboxScopeName(NAME_PREFIX, scopeId);
        await attest(name, scopeId);
        await drop(name);
      }),
  };
}
