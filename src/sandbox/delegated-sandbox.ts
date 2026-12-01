import { calculateJwkThumbprint, importJWK, SignJWT, type JWK } from "jose";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { canonicalPerson } from "../directory/person.ts";
import { ephemeralCredLinkPaths, type CredentialPathSpec } from "../credentials/resident-paths.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import { sleep } from "../util/async.ts";
import { errMessage } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { createExecExport, createExecFileOps, tempPathBeside } from "./exec-file-ops.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import {
  CapabilityUnsupportedError,
  type AgentComputerProfile,
  type ComputerStatus,
  type ExecResult,
  type Sandbox,
} from "./sandbox.ts";

const ASSERTION_TTL_SEC = 60;
const CONTROL_TIMEOUT_MS = 60_000;
const EXEC_RESPONSE_SLACK_MS = 60_000;
const JOB_WAIT_SEC = 20;
const READY_POLL_MS = 5_000;
const GUEST_PROBE_TIMEOUT_SEC = 15;
const MISSING_FILE_EXIT = 3;
const TRANSFER_CHUNK_BYTES = 3 * 1024 * 1024;
const ACTIVE_JOB = new Set(["queued", "running"]);
const SUCCEEDED_JOB = new Set(["succeeded", "succeeded_with_warnings"]);

interface ListedComputer {
  name: string;
  ready: boolean;
  lastStatus: string;
  activeJobId?: string;
}

type CreateReply = { jobId: string } | { alreadyRunning: { name: string; ready: boolean } };

interface JobReply {
  status: string;
  events: Array<{ type: string; step?: string; detail?: string }>;
  nextCursor: number;
  error?: { code: string; message: string; hint?: string };
}

interface ExecReply {
  code: number;
  timedOut: boolean;
  stdoutBase64: string;
  stderrBase64: string;
}

export class DelegatedComputerError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, body: string) {
    let detail = body.slice(0, 500);
    let code: string | undefined;
    try {
      const parsed = JSON.parse(body) as { error?: { code?: string; message?: string; hint?: string } };
      code = parsed.error?.code;
      if (parsed.error?.message) detail = [parsed.error.message, parsed.error.hint].filter(Boolean).join(" ");
    } catch {
      code = undefined;
    }
    super(`delegated computer service answered ${status}${code ? ` ${code}` : ""}: ${detail}`);
    this.name = "DelegatedComputerError";
    this.status = status;
    this.code = code;
  }
}

export interface DelegatedSandboxOptions {
  url: string;
  signingJwk: JWK;
  homeDir: string;
  ownerOf(backingScopeId: string): Promise<string | undefined>;
  namePrefix?: string;
  defaultTimeoutSec?: number;
  credentialPaths?: CredentialPathSpec[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  extraTools?: readonly string[];
  fetchImpl?: typeof fetch;
  onError?(e: { category: string; code: string; message: string; scopeLabel?: string }): void;
}

export async function delegatedSigningKey(
  jwk: JWK,
): Promise<{ key: Awaited<ReturnType<typeof importJWK>>; kid: string; publicJwk: JWK }> {
  const { d: _private, kid: _ignored, ...publicJwk } = jwk;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d)
    throw new Error("DELEGATED_SANDBOX_SIGNING_JWK must be a private P-256 (ES256) JWK");
  const kid = await calculateJwkThumbprint(publicJwk, "sha256");
  return {
    key: await importJWK({ ...jwk, kid }, "ES256"),
    kid,
    publicJwk: { ...publicJwk, kid, alg: "ES256", use: "sig" },
  };
}

export function createDelegatedSandbox(opts: DelegatedSandboxOptions): Sandbox {
  const prefix = opts.namePrefix ?? "qm";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 120;
  const signing = delegatedSigningKey(opts.signingJwk);
  const ready = new Set<string>();

  async function assertion(owner: string, rawBody: string): Promise<string> {
    const { key, kid } = await signing;
    return new SignJWT({ bh: createHash("sha256").update(rawBody, "utf8").digest("base64url") })
      .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" })
      .setSubject(owner)
      .setAudience(opts.url)
      .setIssuedAt()
      .setExpirationTime(`${ASSERTION_TTL_SEC}s`)
      .setJti(randomUUID())
      .sign(key);
  }

  async function call<T>(owner: string, body: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const raw = JSON.stringify(body);
    const res = await fetchImpl(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await assertion(owner, raw)}` },
      body: raw,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new DelegatedComputerError(res.status, text);
    return JSON.parse(text) as T;
  }

  async function ownerForScope(scope: string): Promise<string> {
    const creator = await opts.ownerOf(scope);
    if (!creator)
      throw new Error(`delegated computer ${scope} has no recorded creator, so QM cannot act for anyone on it`);
    const owner = canonicalPerson(creator);
    if (!owner.includes("@"))
      throw new Error(
        `delegated computers act as their creator's email identity; ${owner} has none (link it with POST /v1/admin/principal-links)`,
      );
    return owner;
  }

  function scopeOf(name: string): string {
    const scope = base.scopeFor(name);
    if (!scope) throw new Error(`delegated computer ${name} was not provisioned in this process`);
    return scope;
  }

  const ownerFor = (name: string): Promise<string> => ownerForScope(scopeOf(name));

  async function listed(owner: string, name: string): Promise<ListedComputer | undefined> {
    const reply = await call<{ stacks: ListedComputer[] }>(owner, { action: "list" }, CONTROL_TIMEOUT_MS);
    return reply.stacks.find((computer) => computer.name === name);
  }

  async function waitForJob(owner: string, jobId: string, onStatus?: (text: string) => void): Promise<void> {
    let cursor = 0;
    for (;;) {
      const job = await call<JobReply>(
        owner,
        { action: "get_job", jobId, cursor, waitSeconds: JOB_WAIT_SEC },
        CONTROL_TIMEOUT_MS + JOB_WAIT_SEC * 1000,
      );
      cursor = job.nextCursor;
      for (const event of job.events) onStatus?.(event.detail ?? event.step ?? event.type);
      if (ACTIVE_JOB.has(job.status)) continue;
      if (SUCCEEDED_JOB.has(job.status)) return;
      throw new Error(
        `delegated computer job ${jobId} ${job.status}${job.error ? `: ${job.error.message}${job.error.hint ? ` ${job.error.hint}` : ""}` : ""}`,
      );
    }
  }

  async function waitUntilReady(owner: string, name: string): Promise<void> {
    for (;;) {
      const computer = await listed(owner, name);
      if (!computer) throw new Error(`delegated computer ${name} disappeared while starting`);
      if (computer.ready) return;
      if (computer.activeJobId) return waitForJob(owner, computer.activeJobId);
      await sleep(READY_POLL_MS);
    }
  }

  async function ensureResident(name: string, onStatus?: (text: string) => void): Promise<{ coldStart: boolean }> {
    const owner = await ownerFor(name);
    const current = await listed(owner, name);
    if (current?.ready) {
      ready.add(name);
      return { coldStart: false };
    }
    let jobId = current?.activeJobId;
    if (!jobId) {
      onStatus?.("asking the organization's computer service for this computer");
      const created = await call<CreateReply>(
        owner,
        { action: "create", requestId: `${name}-${Date.now()}`, name },
        CONTROL_TIMEOUT_MS,
      );
      if ("alreadyRunning" in created) {
        if (!created.alreadyRunning.ready) await waitUntilReady(owner, name);
        ready.add(name);
        return { coldStart: false };
      }
      jobId = created.jobId;
    }
    await waitForJob(owner, jobId, onStatus);
    ready.add(name);
    return { coldStart: true };
  }

  async function execBytes(
    name: string,
    script: string,
    timeoutSec: number,
  ): Promise<{ stdout: Buffer; stderr: Buffer; code: number; timedOut: boolean }> {
    const reply = await call<ExecReply>(
      await ownerFor(name),
      { action: "exec", name, script, timeoutSec },
      timeoutSec * 1000 + EXEC_RESPONSE_SLACK_MS,
    );
    return {
      stdout: Buffer.from(reply.stdoutBase64, "base64"),
      stderr: Buffer.from(reply.stderrBase64, "base64"),
      code: reply.code,
      timedOut: reply.timedOut,
    };
  }

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const r = await execBytes(name, script, timeoutSec);
    return { stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), code: r.code, timedOut: r.timedOut };
  }

  async function checked(name: string, script: string, what: string): Promise<ExecResult> {
    const r = await execRaw(name, script, defaultTimeoutSec);
    if (r.code !== 0)
      throw new Error(
        `delegated computer ${what} failed (rc=${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
      );
    return r;
  }

  async function writeAbsBytes(name: string, absPath: string, data: Uint8Array): Promise<void> {
    const tmp = tempPathBeside(absPath);
    const dir = shq(posix.dirname(absPath));
    if (data.length === 0) {
      await checked(name, `mkdir -p ${dir} && : > ${shq(tmp)} && mv -f ${shq(tmp)} ${shq(absPath)}`, "write");
      return;
    }
    for (let offset = 0; offset < data.length; offset += TRANSFER_CHUNK_BYTES) {
      const chunk = Buffer.from(data.subarray(offset, offset + TRANSFER_CHUNK_BYTES)).toString("base64");
      const redirect = offset === 0 ? ">" : ">>";
      await checked(
        name,
        `mkdir -p ${dir} && base64 -d ${redirect} ${shq(tmp)} <<'QM_DELEGATED_EOF'\n${chunk}\nQM_DELEGATED_EOF`,
        "write",
      );
    }
    await checked(name, `mv -f ${shq(tmp)} ${shq(absPath)}`, "write");
  }

  async function readAbsBytes(name: string, absPath: string): Promise<Uint8Array | null> {
    const stat = await execRaw(
      name,
      `[ -f ${shq(absPath)} ] || exit ${MISSING_FILE_EXIT}; stat -c %s ${shq(absPath)}`,
      defaultTimeoutSec,
    );
    if (stat.code === MISSING_FILE_EXIT) return null;
    if (stat.code !== 0)
      throw new Error(`delegated computer read failed (rc=${stat.code}): ${stat.stderr.trim().slice(0, 300)}`);
    const size = Number(stat.stdout.trim());
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < size; offset += TRANSFER_CHUNK_BYTES) {
      const r = await execBytes(
        name,
        `tail -c +${offset + 1} ${shq(absPath)} | head -c ${TRANSFER_CHUNK_BYTES}`,
        defaultTimeoutSec,
      );
      if (r.code !== 0)
        throw new Error(
          `delegated computer read failed (rc=${r.code}): ${r.stderr.toString("utf8").trim().slice(0, 300)}`,
        );
      chunks.push(r.stdout);
    }
    return Buffer.concat(chunks);
  }

  async function deleteComputer(name: string, scope: string): Promise<void> {
    try {
      await call(
        await ownerForScope(scope),
        { action: "destroy", requestId: `${name}-d${Date.now()}`, name, reason: "QM retired this computer" },
        CONTROL_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof DelegatedComputerError && error.code === "devbox_not_found") return;
      throw error;
    } finally {
      ready.delete(name);
    }
  }

  const base = createExecSandboxBase({
    label: "delegated",
    prefix,
    homeDir: opts.homeDir,
    defaultTimeoutSec,
    credentialPaths: opts.credentialPaths ?? [],
    ...(opts.layerToolFiles ? { installLayerTools: createLayerToolInstaller(opts.layerToolFiles) } : {}),
    deleteFailureCode: "delegated_delete_failed",
    onError: opts.onError,
    exec: execRaw,
    writeAbsBytes,
    readAbsBytes,
    ensureResident,
    isProvisioned: (name) => ready.has(name),
    recreateScratch: () => Promise.reject(new CapabilityUnsupportedError("delegated", "disposable scratch computers")),
    deleteInstance: (name) => deleteComputer(name, scopeOf(name)),
    forgetInstance: (name) => ready.delete(name),
  });

  const profile: AgentComputerProfile = {
    backend: "delegated",
    writablePersistence: "resident_disk",
    processSessions: true,
    actsAsCreator: true,
    egressEnforcement: "none",
    spec: {
      os: "a computer run by this organization's own service for the person who created it, with that person's own checkout and credentials",
      tools: [...(opts.extraTools ?? [])],
      homeDir: opts.homeDir,
      workdir: base.workspaceDir,
    },
  };

  const procIo: ExecProcessIo = {
    run: (handle, command, execOpts) =>
      execRaw(handle.id, command, execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec),
  };
  const procSessions = createExecProcessSessions(procIo);
  const execFileOps = createExecFileOps({ label: "delegated", exec: execRaw, writeInline: writeAbsBytes });
  const execExport = createExecExport({
    label: "delegated",
    exec: execRaw,
    readAbsBytes,
    defaultHomeDir: opts.homeDir,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  return {
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    provision: base.provision,
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,
    exportFiles: execExport.exportFiles,
    teardown: base.teardown,

    async computerStatus(scopeId: string): Promise<ComputerStatus> {
      const name = sandboxScopeName(prefix, scopeId);
      let computer: ListedComputer | undefined;
      try {
        computer = await listed(await ownerForScope(scopeId), name);
      } catch (error) {
        return { machine: `lookup failed: ${errMessage(error)}`, guestResponsive: false };
      }
      if (!computer) return { machine: "no computer provisioned yet", provisioned: false, guestResponsive: false };
      const machine = `delegated computer ${name} ${computer.lastStatus}${computer.ready ? "" : " (starting)"}`;
      if (!computer.ready || !base.scopeFor(name))
        return { machine, listed: computer.lastStatus, provisioned: true, guestResponsive: false };
      try {
        const probe = await execRaw(name, "true", GUEST_PROBE_TIMEOUT_SEC);
        return {
          machine,
          listed: computer.lastStatus,
          lifecycleState: "running",
          provisioned: true,
          guestResponsive: probe.code === 0,
        };
      } catch (error) {
        return {
          machine,
          listed: computer.lastStatus,
          provisioned: true,
          guestResponsive: false,
          probeError: errMessage(error),
        };
      }
    },

    destroyScope: (scopeId: string) =>
      base.provisionQueue(scopeId, () => deleteComputer(sandboxScopeName(prefix, scopeId), scopeId)),
  };
}
