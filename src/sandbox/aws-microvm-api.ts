import { randomBytes } from "node:crypto";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { fetchWithRetry, sleep } from "../util/async.ts";
import { errMessage, execFailure, swallow, withRequestId } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { tempPathBeside } from "./exec-file-ops.ts";

type CredentialProvider = () => Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}>;

const API = "/2025-09-09";

export type MicrovmLifecycleState = "PENDING" | "RUNNING" | "SUSPENDING" | "SUSPENDED" | "TERMINATING" | "TERMINATED";

export class AwsApiError extends Error {
  status: number;
  awsCode?: string;
  constructor(message: string, status: number, awsCode?: string) {
    super(message);
    this.name = "AwsApiError";
    this.status = status;
    if (awsCode) this.awsCode = awsCode;
  }
}

export interface MicrovmImageSummary {
  name: string;
  imageArn: string;
  state: string;
  latestActiveImageVersion: string | null;
  imageVersion?: string;
}

interface RunMicrovmInput {
  imageIdentifier: string;
  imageVersion?: string;
  ingressNetworkConnectors: string[];
  egressNetworkConnectors: string[];
  executionRoleArn?: string;
  idlePolicy?: { autoResumeEnabled: boolean; maxIdleDurationSeconds: number; suspendedDurationSeconds: number };
  maximumDurationInSeconds?: number;
  clientToken?: string;
}

export interface MicrovmDescription {
  microvmId: string;
  endpoint?: string;
  state: MicrovmLifecycleState;
  startedAt?: number;
  imageVersion?: string;
  stateReason?: string;
}

export interface AwsMicrovmApiOptions {
  region: string;
  profile?: string;
  credentials?: CredentialProvider;
  host?: string;
  fetchImpl?: typeof fetch;
}

export interface AwsMicrovmApi {
  listImages(nameFilter?: string): Promise<MicrovmImageSummary[]>;
  findImage(name: string): Promise<MicrovmImageSummary | null>;
  createImage(input: {
    name: string;
    s3Uri: string;
    baseImageArn: string;
    buildRoleArn: string;
    clientToken?: string;
  }): Promise<MicrovmImageSummary>;
  updateImage(input: {
    imageIdentifier: string;
    s3Uri: string;
    baseImageArn: string;
    buildRoleArn: string;
    clientToken?: string;
  }): Promise<MicrovmImageSummary>;
  runMicrovm(input: RunMicrovmInput): Promise<MicrovmDescription>;
  getMicrovm(id: string): Promise<MicrovmDescription>;
  tryGetMicrovm(id: string): Promise<MicrovmDescription | null>;
  createAuthToken(id: string, expirationInMinutes: number): Promise<string>;
  suspend(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  terminate(id: string): Promise<void>;
  waitForState(
    id: string,
    target: MicrovmLifecycleState,
    opts?: { timeoutMs?: number; intervalMs?: number },
  ): Promise<MicrovmDescription>;
}

export function createMicrovmApi(opts: AwsMicrovmApiOptions): AwsMicrovmApi {
  const region = opts.region;
  const host = opts.host ?? `lambda.${region}.amazonaws.com`;
  const doFetch = opts.fetchImpl ?? fetch;
  const credentials = opts.credentials ?? defaultProvider(opts.profile ? { profile: opts.profile } : {});
  const signer = new SignatureV4({ service: "lambda", region, sha256: Sha256, credentials });

  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    query: Record<string, string> = {},
  ): Promise<{ status: number; json: T }> {
    const payload = body === undefined ? "" : JSON.stringify(body);
    const search = new URLSearchParams(query).toString();
    const signed = await signer.sign({
      method,
      protocol: "https:",
      hostname: host,
      path,
      headers: { host, "content-type": "application/json" },
      body: payload,
      query,
    });
    const res = await fetchWithRetry(
      (signal) =>
        doFetch(`https://${host}${path}${search ? `?${search}` : ""}`, {
          method,
          headers: signed.headers as Record<string, string>,
          signal,
          ...(payload ? { body: payload } : {}),
        }),
      method === "POST" ? "refused" : "idempotent",
    );
    const text = await res.text();
    let json: unknown = undefined;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { message: text };
      }
    }
    if (res.status < 200 || res.status >= 300) {
      const msg = (json as { message?: string } | undefined)?.message ?? text ?? `HTTP ${res.status}`;
      const awsCode = res.headers.get("x-amzn-errortype") ?? undefined;
      throw new AwsApiError(
        withRequestId(`lambda-microvms ${method} ${path} -> ${res.status}: ${msg}`, res.headers),
        res.status,
        awsCode,
      );
    }
    return { status: res.status, json: (json ?? {}) as T };
  }

  const api: AwsMicrovmApi = {
    async listImages(nameFilter?: string) {
      const items: MicrovmImageSummary[] = [];
      let next: string | undefined;
      do {
        const { json } = await call<{ items?: MicrovmImageSummary[]; nextToken?: string }>(
          "GET",
          `${API}/microvm-images`,
          undefined,
          { ...(nameFilter ? { nameFilter } : {}), ...(next ? { nextToken: next } : {}) },
        );
        items.push(...(json.items ?? []));
        next = json.nextToken;
      } while (next);
      return items;
    },
    async findImage(name) {
      return (await api.listImages(name)).find((i) => i.name === name) ?? null;
    },
    async createImage({ name, s3Uri, baseImageArn, buildRoleArn, clientToken }) {
      const { json } = await call<MicrovmImageSummary>("POST", `${API}/microvm-images`, {
        name,
        codeArtifact: { uri: s3Uri },
        baseImageArn,
        buildRoleArn,
        ...(clientToken ? { clientToken } : {}),
      });
      return json;
    },
    async updateImage({ imageIdentifier, s3Uri, baseImageArn, buildRoleArn, clientToken }) {
      const { json } = await call<MicrovmImageSummary>(
        "PUT",
        `${API}/microvm-images/${encodeURIComponent(imageIdentifier)}`,
        {
          codeArtifact: { uri: s3Uri },
          baseImageArn,
          buildRoleArn,
          ...(clientToken ? { clientToken } : {}),
        },
      );
      return json;
    },
    async runMicrovm(input) {
      const { json } = await call<MicrovmDescription>("POST", `${API}/microvms`, {
        imageIdentifier: input.imageIdentifier,
        ...(input.imageVersion ? { imageVersion: input.imageVersion } : {}),
        ingressNetworkConnectors: input.ingressNetworkConnectors,
        egressNetworkConnectors: input.egressNetworkConnectors,
        ...(input.executionRoleArn ? { executionRoleArn: input.executionRoleArn } : {}),
        ...(input.idlePolicy ? { idlePolicy: input.idlePolicy } : {}),
        ...(input.maximumDurationInSeconds ? { maximumDurationInSeconds: input.maximumDurationInSeconds } : {}),
        ...(input.clientToken ? { clientToken: input.clientToken } : {}),
      });
      return json;
    },
    async getMicrovm(id) {
      const { json } = await call<MicrovmDescription>("GET", `${API}/microvms/${encodeURIComponent(id)}`);
      return json;
    },
    async tryGetMicrovm(id) {
      try {
        return await api.getMicrovm(id);
      } catch (e) {
        if (e instanceof AwsApiError && e.status === 404) return null;
        throw e;
      }
    },
    async createAuthToken(id, expirationInMinutes) {
      const { json } = await call<{ authToken: Record<string, string> }>(
        "POST",
        `${API}/microvms/${encodeURIComponent(id)}/auth-token`,
        { allowedPorts: [{ allPorts: {} }], expirationInMinutes },
      );
      const tok = json.authToken?.["X-aws-proxy-auth"] ?? Object.values(json.authToken ?? {})[0];
      if (!tok) throw new AwsApiError("auth-token response missing token", 200);
      return tok;
    },
    async suspend(id) {
      await call("POST", `${API}/microvms/${encodeURIComponent(id)}/suspend`);
    },
    async resume(id) {
      await call("POST", `${API}/microvms/${encodeURIComponent(id)}/resume`);
    },
    async terminate(id) {
      await call("DELETE", `${API}/microvms/${encodeURIComponent(id)}`);
    },
    async waitForState(id, target, waitOpts) {
      const timeoutMs = waitOpts?.timeoutMs ?? 120_000;
      const started = Date.now();
      const deadline = started + timeoutMs;
      let last: MicrovmDescription | null = null;
      while (Date.now() < deadline) {
        last = await api.getMicrovm(id);
        if (last.state === target) return last;
        if (last.state === "TERMINATED" && target !== "TERMINATED") {
          throw new AwsApiError(`microVM ${id} terminated while waiting for ${target}: ${last.stateReason ?? ""}`, 409);
        }
        await sleep(waitOpts?.intervalMs ?? pollInterval(started, 1500));
      }
      throw new AwsApiError(`timed out waiting for microVM ${id} to reach ${target} (last=${last?.state})`, 504);
    },
  };
  return api;
}

const FAST_POLL_MS = 200;
const DAEMON_PING_MS = 8000;
const FAST_POLL_WINDOW_MS = 15_000;
const pollInterval = (startedMs: number, slowMs: number): number =>
  Date.now() - startedMs < FAST_POLL_WINDOW_MS ? FAST_POLL_MS : slowMs;

export interface VmFetchOptions {
  method?: string;
  body?: unknown;
  port?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function vmFetch(
  endpoint: string,
  token: string,
  path: string,
  opts: VmFetchOptions = {},
): Promise<{ status: number; text: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const res = await doFetch(`https://${endpoint}${path}`, {
    redirect: "error",
    method: opts.method ?? "GET",
    headers: {
      "X-aws-proxy-auth": token,
      "X-aws-proxy-port": String(opts.port ?? 8080),
      ...(payload ? { "content-type": "application/json" } : {}),
    },
    ...(payload ? { body: payload } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
  return { status: res.status, text: await res.text() };
}

export interface MicrovmClientOptions {
  agentPort: number;
  tokenTtlMinutes: number;
  writeChunkBytes?: number;
  fetchImpl?: typeof fetch;
}

interface MicrovmExecResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}

export interface MicrovmClient {
  tokenFor(id: string): Promise<string>;
  execRaw(id: string, endpoint: string, cmd: string, timeoutSec: number): Promise<MicrovmExecResult>;
  writeAbs(id: string, endpoint: string, absPath: string, data: Uint8Array): Promise<void>;
  readAbs(id: string, endpoint: string, absPath: string): Promise<Uint8Array | null>;
  waitDaemon(id: string, endpoint: string): Promise<void>;
  ensureRunning(id: string, endpoint: string, observed?: MicrovmDescription): Promise<void>;
  evict(id: string): void;
}

export function createMicrovmClient(api: AwsMicrovmApi, opts: MicrovmClientOptions): MicrovmClient {
  const { agentPort, tokenTtlMinutes } = opts;
  const writeChunkBytes = opts.writeChunkBytes ?? 32 * 1024 * 1024;
  const fetchOpt = opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {};
  const tokenById = new Map<string, { token: string; expMs: number }>();

  async function tokenFor(id: string): Promise<string> {
    const cached = tokenById.get(id);
    if (cached && cached.expMs - Date.now() > 5 * 60_000) return cached.token;
    const token = await api.createAuthToken(id, tokenTtlMinutes);
    tokenById.set(id, { token, expMs: Date.now() + tokenTtlMinutes * 60_000 });
    return token;
  }

  async function daemon(
    id: string,
    endpoint: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<{ status: number; text: string }> {
    const send = async (): Promise<{ status: number; text: string }> =>
      vmFetch(endpoint, await tokenFor(id), path, {
        method: "POST",
        body,
        port: agentPort,
        ...(timeoutMs ? { timeoutMs } : {}),
        ...fetchOpt,
      });
    let res = await send();
    if (res.status === 401 || res.status === 403) {
      tokenById.delete(id);
      res = await send();
    }
    return res;
  }

  async function execRaw(id: string, endpoint: string, cmd: string, timeoutSec: number): Promise<MicrovmExecResult> {
    const mark = `/tmp/.qm-exec-${randomBytes(8).toString("hex")}`;
    const send = () =>
      daemon(id, endpoint, "/exec", { cmd: `: > ${mark} || exit; ${cmd}`, timeoutSec }, (timeoutSec + 15) * 1000);
    const started = Date.now();
    let res = await send();
    let note = "";
    if (res.status === 502) {
      const first = `a 502 at ${Date.now() - started}ms (${res.text})`;
      const seen = await daemon(id, endpoint, "/read", { path: mark }, DAEMON_PING_MS).catch((e: unknown) => ({
        status: 0,
        text: errMessage(e),
      }));
      if (seen.status === 200) note = `, connection dropped after the command started (${first})`;
      else if (seen.status !== 404)
        note = `, could not check whether the command started (${seen.status} ${seen.text}) after ${first}`;
      else {
        note = `, sent again after ${first}`;
        res = await send().catch((e: unknown) => ({ status: 0, text: errMessage(e) }));
        if (res.status === 200) console.warn(`[aws-microvm] ${id}: exec never started, sent again after ${first}`);
      }
    }
    if (res.status !== 200) throw new Error(`microVM exec failed (${res.status})${note}: ${res.text}`);
    const j = JSON.parse(res.text) as { stdout?: string; stderr?: string; code: number; timedOut?: boolean };
    return { stdout: j.stdout ?? "", stderr: j.stderr ?? "", code: j.code, timedOut: !!j.timedOut };
  }

  async function writeOnce(id: string, endpoint: string, absPath: string, data: Uint8Array): Promise<void> {
    const res = await daemon(id, endpoint, "/write", { path: absPath, b64: Buffer.from(data).toString("base64") });
    if (res.status !== 200) throw new Error(`microVM write ${absPath} failed (${res.status}): ${res.text}`);
  }

  async function writeAbs(id: string, endpoint: string, absPath: string, data: Uint8Array): Promise<void> {
    if (data.byteLength <= writeChunkBytes) return writeOnce(id, endpoint, absPath, data);
    const stem = tempPathBeside(absPath);
    const parts: string[] = [];
    try {
      for (let offset = 0; offset < data.byteLength; offset += writeChunkBytes) {
        parts.push(`${stem}.part-${parts.length}`);
        await writeOnce(id, endpoint, parts[parts.length - 1]!, data.subarray(offset, offset + writeChunkBytes));
      }
      const joined = `${stem}.joined`;
      const r = await execRaw(
        id,
        endpoint,
        `cat ${parts.map(shq).join(" ")} > ${shq(joined)} && [ "$(wc -c < ${shq(joined)})" -eq ${data.byteLength} ] && { chmod --reference=${shq(absPath)} ${shq(joined)} 2>/dev/null || true; } && mv -fT ${shq(joined)} ${shq(absPath)}`,
        300,
      );
      if (r.code !== 0) throw execFailure(`microVM write ${absPath} (joining ${parts.length} parts)`, r);
    } finally {
      await execRaw(id, endpoint, `rm -f ${shq(stem)}.part-* ${shq(stem)}.joined`, 60).catch((e) =>
        swallow("microvm: remove write parts", e),
      );
    }
  }

  async function readAbs(id: string, endpoint: string, absPath: string): Promise<Uint8Array | null> {
    const res = await daemon(id, endpoint, "/read", { path: absPath });
    if (res.status === 404) return null;
    if (res.status !== 200)
      throw new Error(`microVM read ${absPath} failed (${res.status}): ${res.text.slice(0, 200)}`);
    return Buffer.from((JSON.parse(res.text) as { b64: string }).b64, "base64");
  }

  async function waitDaemon(id: string, endpoint: string, resumeError?: unknown): Promise<void> {
    const started = Date.now();
    const deadline = started + 60_000;
    let lastErr = "";
    let throttled = 0;
    while (Date.now() < deadline) {
      try {
        const res = await vmFetch(endpoint, await tokenFor(id), "/health", {
          method: "GET",
          port: agentPort,
          timeoutMs: DAEMON_PING_MS,
          ...fetchOpt,
        });
        if (res.status === 200) return;
        if (res.status === 429) {
          if (++throttled >= 3) return;
        } else {
          throttled = 0;
          lastErr = `http ${res.status}`;
        }
      } catch (e) {
        throttled = 0;
        lastErr = errMessage(e);
      }
      await sleep(pollInterval(started, 2000));
    }
    const resumed = resumeError === undefined ? "" : ` after resume failed: ${errMessage(resumeError)}`;
    throw new Error(`microVM ${id} exec daemon never became reachable${resumed}: ${lastErr}`);
  }

  async function ensureRunning(id: string, endpoint: string, observed?: MicrovmDescription): Promise<void> {
    const desc = observed ?? (await api.getMicrovm(id));
    if (desc.microvmId !== id) throw new Error("microVM state belongs to another body");
    if (desc.state === "RUNNING") return;
    if (desc.state === "TERMINATED" || desc.state === "TERMINATING")
      throw new Error(`microVM ${id} is ${desc.state}, cannot run`);
    let resumeError: unknown;
    if (desc.state === "SUSPENDED")
      await api.resume(id).catch((e: unknown) => swallow("aws-microvm: resume", (resumeError = e)));
    await waitDaemon(id, endpoint, resumeError);
  }

  return { tokenFor, execRaw, writeAbs, readAbs, waitDaemon, ensureRunning, evict: (id) => void tokenById.delete(id) };
}
