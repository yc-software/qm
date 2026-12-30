import { Porter, NotFoundError, SandboxError } from "porter-sandbox";
import { sleep } from "../util/async.ts";
import { shq } from "../util/shell.ts";
import { shortHash } from "../util/crypto.ts";
import type { ExecResult } from "./sandbox.ts";
import { createExecByteFiles } from "./exec-file-ops.ts";

const EXIT_GRACE_MS = 60_000;
const CREATE_DEADLINE_MS = 180_000;
const CREATE_POLL_MS = 500;
const RETIRE_DEADLINE_MS = 120_000;
const RETIRE_POLL_MS = 500;

export interface PorterSandboxLike {
  readonly id: string;
  readonly phase: string | null;
  readonly tags: Record<string, string> | null;
  refresh(): Promise<{ name: string; host?: string; internal_address?: string }>;
  terminate(): Promise<void>;
}

export interface PorterSandboxSpec {
  image: string;
  name?: string;
  command?: string[];
  tags?: Record<string, string>;
  env?: Record<string, string>;
  volume_mounts?: Record<string, string>;
  egress?: { allowed_destinations: string[] };
  networking?: Array<{
    port: number;
    internal?: boolean;
    domains?: Array<{ domain?: string; visibility?: "public" | "private" }>;
  }>;
  resources?: { memory?: string };
  ttl_seconds?: number;
}

export interface PorterClientLike {
  sandboxes: {
    create(spec: PorterSandboxSpec): Promise<PorterSandboxLike>;
    get(name: string): Promise<PorterSandboxLike>;
    list(options?: { tags?: Record<string, string>; page?: number }): Promise<PorterSandboxLike[]>;
    raw: {
      get(id: string): Promise<{ phase: string; host?: string }>;
      exec(
        id: string,
        body: { command: string[] },
        options?: { timeoutMs?: number },
      ): Promise<{ stdout: string; stderr: string; exit_code: number }>;
    };
  };
  volumes: {
    create(body: { name?: string }): Promise<{ id: string }>;
    get(name: string): Promise<{ id: string }>;
    delete(name: string): Promise<void>;
    raw: {
      writeFile(
        id: string,
        body: Uint8Array,
        options: { path: string },
        requestOptions?: { timeoutMs?: number },
      ): Promise<void>;
    };
  };
}

const enrichPorterError = (e: unknown): unknown => {
  if (e instanceof SandboxError) {
    const detail = (e.body as { message?: string } | null)?.message;
    if (detail && !e.message.includes(detail)) e.message = `${e.message}: ${detail}`;
  }
  return e;
};

export function withPorterErrorDetails<T>(value: T): T {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
  return new Proxy(value as object, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return withPorterErrorDetails(v);
      return (...args: unknown[]) => {
        let out: unknown;
        try {
          out = v.apply(target, args);
        } catch (e) {
          throw enrichPorterError(e);
        }
        if (out instanceof Promise) {
          return out.then(
            (r) => withPorterErrorDetails(r),
            (e) => {
              throw enrichPorterError(e);
            },
          );
        }
        return withPorterErrorDetails(out);
      };
    },
  }) as T;
}

export function createPorterClient(opts: { token?: string; baseUrl?: string }): PorterClientLike {
  return withPorterErrorDetails(
    new Porter({
      ...(opts.token ? { apiKey: opts.token } : {}),
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    }) as PorterClientLike,
  );
}

export const porterSlug = (prefix: string, id: string): string => {
  const cleaned = id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${prefix}-${cleaned.slice(0, 28).replace(/-+$/, "") || "scope"}-${shortHash(id)}`;
};

export const porterDnsLabel = (name: string): string => {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned === name && cleaned.length <= 63) return cleaned;
  return `${cleaned.slice(0, 56).replace(/-+$/, "") || "app"}-${shortHash(name)}`;
};

export async function ensurePorterVolume(
  client: PorterClientLike,
  name: string,
): Promise<{ id: string; created: boolean }> {
  try {
    return { id: (await client.volumes.get(name)).id, created: false };
  } catch (e) {
    if (!(e instanceof NotFoundError)) throw e;
    return { id: (await client.volumes.create({ name })).id, created: true };
  }
}

export async function listPorterSandboxes(
  client: PorterClientLike,
  tags: Record<string, string>,
): Promise<PorterSandboxLike[]> {
  const all: PorterSandboxLike[] = [];
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const fresh = (await client.sandboxes.list({ tags, page })).filter((b) => !seen.has(b.id));
    if (fresh.length === 0) return all;
    for (const b of fresh) seen.add(b.id);
    all.push(...fresh);
  }
}

const SETTLED_PHASES = new Set(["succeeded", "failed", "terminated"]);

export const porterPhaseSettled = (phase: string | null): boolean => SETTLED_PHASES.has(phase ?? "");

export async function retirePorterBody(sb: PorterSandboxLike, drain: boolean): Promise<void> {
  const gone = (e: unknown): boolean => e instanceof NotFoundError;
  if (porterPhaseSettled(sb.phase)) return;
  try {
    await sb.terminate();
  } catch (e) {
    if (gone(e)) return;
    throw e;
  }
  if (!drain) return;
  const deadline = Date.now() + RETIRE_DEADLINE_MS;
  while (!porterPhaseSettled(sb.phase)) {
    if (Date.now() > deadline)
      throw new Error(`porter sandbox ${sb.id} did not terminate within ${RETIRE_DEADLINE_MS}ms`);
    await sleep(RETIRE_POLL_MS);
    try {
      await sb.refresh();
    } catch (e) {
      if (gone(e)) return;
      throw e;
    }
  }
}

export async function waitPorterRunning(name: string, sb: PorterSandboxLike): Promise<void> {
  const deadline = Date.now() + CREATE_DEADLINE_MS;
  while (sb.phase !== "running") {
    if (porterPhaseSettled(sb.phase)) {
      throw new Error(`porter sandbox ${name} entered ${sb.phase} before running`);
    }
    if (Date.now() > deadline) throw new Error(`porter sandbox ${name} not running after ${CREATE_DEADLINE_MS}ms`);
    if (sb.phase !== null) await sleep(CREATE_POLL_MS);
    await sb.refresh();
  }
}

export interface PorterExec {
  execRaw(id: string, script: string, timeoutSec: number): Promise<ExecResult>;
  writeAbsBytes(id: string, absPath: string, data: Uint8Array): Promise<void>;
  readAbsBytes(id: string, absPath: string): Promise<Uint8Array | null>;
}

export function createPorterExec(client: PorterClientLike, resolveId: (id: string) => Promise<string>): PorterExec {
  async function execRaw(id: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const wrapped = `timeout -k 5 ${timeoutSec} sh -c ${shq(script)}`;
    const r = await client.sandboxes.raw.exec(
      await resolveId(id),
      { command: ["sh", "-c", wrapped] },
      { timeoutMs: timeoutSec * 1000 + EXIT_GRACE_MS },
    );
    return { stdout: r.stdout, stderr: r.stderr, code: r.exit_code, timedOut: r.exit_code === 124 };
  }

  return { execRaw, ...createExecByteFiles("porter", execRaw) };
}
