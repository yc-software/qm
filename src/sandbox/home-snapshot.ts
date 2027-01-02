import { randomUUID } from "node:crypto";
import { measureHomeArchive, uploadHomeArchive, archiveReceipts, extractHomeArchive } from "./home-archive.ts";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { shq } from "../util/shell.ts";
import { endUnfinishedSessionsSh } from "./exec-process-session.ts";
import { errMessage, errText, swallow, swallowAs } from "../util/errors.ts";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { forEachConcurrent, withTimeout } from "../util/async.ts";
import { isNoSuchKey, s3Client } from "../persistence/s3.ts";
import { displacedPruneGlobs } from "../credentials/resident-paths.ts";
import type { TeardownOptions } from "./sandbox.ts";
import { boundTenant } from "../tenants/context.ts";
import { bootTenant } from "../tenants/boot.ts";
import { transferProxyConfig, withUploadProxy, type TransferNetwork } from "./transfer-proxy.ts";

const SNAPSHOT_PART_BYTES = 64 * 1024 * 1024;
const S3_MAX_PARTS = 10_000;
const S3_MIN_PART_BYTES = 5 * 1024 ** 2;
const S3_MAX_PART_BYTES = 5 * 1024 ** 3;
const PART_TIMEOUT_MS = 10 * 60_000;
export const ROTATION_HOLD_MS = 10 * 60_000;
const MEASURED_RELAY_BYTES_PER_SECOND = 3 * 1024 * 1024;
const MAX_SCOPE_LOCK_MS = 60 * 60_000;
const SIGNING_CONCURRENCY = 8;
const STDERR_BYTES = 4 * 1024;
const stderrTail = `if [[ -f "$d/stderr" && ! -L "$d/stderr" ]]; then tail -c ${STDERR_BYTES + 1} "$d/stderr"; fi`;

function transferDiagnostic(stderr: string) {
  const tail = Buffer.from(stderr).subarray(-STDERR_BYTES - 1);
  if (tail.length <= STDERR_BYTES) return redactSecrets(stderr).trim();
  const newline = tail.indexOf("\n");
  const detail = newline < 0 ? "" : redactSecrets(tail.subarray(newline + 1).toString()).trim();
  return `[stderr truncated to complete lines in last ${STDERR_BYTES} bytes]\n${detail}`.trimEnd();
}

export const HOME_SNAPSHOT_PRUNE = [
  "./.cred-state*",
  ...displacedPruneGlobs(),
  "*/.cache",
  "./.npm/_cacache",
  "./.npm/_npx",
  "./.pnpm-store",
  "./.cargo/registry",
  "./go/pkg/mod",
  "./node_modules",
  "./[!.]*/node_modules",
  "./.qm-harness/bin/node_modules",
  "*/.venv",
  "*/__pycache__",
];

export interface SnapshotBookkeeping {
  lastSnapshotMs?: number;
  lastSnapshotAttemptMs?: number;
  homeDirty?: boolean;
}

export function snapshotDue(
  stored: SnapshotBookkeeping | null | undefined,
  tdOpts: TeardownOptions | undefined,
  intervalMs: number,
  now = Date.now(),
): boolean {
  const last = Math.max(stored?.lastSnapshotMs ?? 0, stored?.lastSnapshotAttemptMs ?? 0);
  if (last && now - last <= intervalMs) return false;
  return !tdOpts?.homeUnchanged || stored?.homeDirty !== false;
}

export async function attemptSnapshot(
  stored: SnapshotBookkeeping | null | undefined,
  record: (patch: SnapshotBookkeeping) => Promise<unknown>,
  capture: () => Promise<unknown>,
  report: (message: string) => void,
): Promise<void> {
  const failing = (stored?.lastSnapshotAttemptMs ?? 0) > (stored?.lastSnapshotMs ?? 0);
  try {
    await record({ lastSnapshotAttemptMs: Date.now() });
    await capture();
  } catch (e) {
    if (failing) swallow("home-snapshot: snapshot still failing", e);
    else report(errMessage(e));
    return;
  }
  await record({ lastSnapshotAttemptMs: undefined }).catch(
    swallowAs("home-snapshot: clear snapshot attempt", undefined),
  );
}

interface SnapshotUpload {
  sign(part: number, expiresIn: number, bytes: number): Promise<string>;
  complete(tags: string[], signal: AbortSignal): Promise<void>;
  abort(): Promise<void>;
}

export interface HomeSnapshotStore {
  open(scope: string, signal: AbortSignal): Promise<{ size: number; etag: string; url: string } | null>;
  createUpload(scope: string, signal: AbortSignal): Promise<SnapshotUpload>;
}

interface HomeSnapshotKeys {
  key: string;
  legacy?: string;
}

export function homeSnapshotKeys(prefix: string, leaf: string): HomeSnapshotKeys {
  const tenant = boundTenant();
  if (tenant === undefined) throw new Error("Home snapshots need a bound tenant");
  return {
    key: `${prefix}/${tenant}/${leaf}`,
    ...(bootTenant() === tenant ? { legacy: `${prefix}/${leaf}` } : {}),
  };
}

export function createS3SnapshotStore(opts: {
  bucket: string;
  prefix: string;
  region?: string;
  s3?: S3Client;
  leafFor?: (scope: string) => string;
}): HomeSnapshotStore {
  const s3 = opts.s3 ?? s3Client(opts.region, { requestChecksumCalculation: "WHEN_REQUIRED" });
  const leafFor = opts.leafFor ?? ((scope: string): string => `${encodeURIComponent(scope)}.tar`);
  const keysFor = (scope: string): HomeSnapshotKeys => homeSnapshotKeys(opts.prefix, leafFor(scope));
  const Bucket = opts.bucket;
  return {
    async open(scope, abortSignal) {
      async function get(Key: string) {
        const target = { Bucket, Key };
        const head = await s3.send(new HeadObjectCommand(target), { abortSignal }).catch((e: unknown) => {
          if (isNoSuchKey(e)) return null;
          throw e;
        });
        if (!head) return null;
        if (!head.ETag) throw new Error("S3 home snapshot missing ETag");
        const url = await getSignedUrl(s3, new GetObjectCommand({ ...target, IfMatch: head.ETag }), {
          expiresIn: PART_TIMEOUT_MS / 1000,
          signableHeaders: new Set(["if-match"]),
        });
        return { size: head.ContentLength ?? -1, etag: head.ETag, url };
      }
      const { key, legacy } = keysFor(scope);
      return (await get(key)) ?? (legacy === undefined ? null : get(legacy));
    },
    async createUpload(scope, abortSignal) {
      const target = { Bucket, Key: keysFor(scope).key };
      const { UploadId } = await s3.send(new CreateMultipartUploadCommand(target), { abortSignal });
      if (!UploadId) throw new Error("S3 did not return a home snapshot upload ID");
      const upload = { ...target, UploadId };
      return {
        sign: (PartNumber, expiresIn, ContentLength) =>
          getSignedUrl(s3, new UploadPartCommand({ ...upload, PartNumber, ContentLength }), {
            expiresIn,
            signableHeaders: new Set(["content-length"]),
          }),
        async complete(tags, signal) {
          const Parts = tags.map((ETag, i) => ({ PartNumber: i + 1, ETag }));
          await s3.send(new CompleteMultipartUploadCommand({ ...upload, MultipartUpload: { Parts } }), {
            abortSignal: signal,
          });
        },
        async abort() {
          await s3.send(new AbortMultipartUploadCommand(upload), { abortSignal: AbortSignal.timeout(30_000) });
        },
      };
    },
  };
}

export interface HomeSnapshotSessionIo<S> {
  runCommand(
    session: S,
    script: string,
    timeoutMs: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readFileBytes(session: S, absPath: string): Promise<Uint8Array | null>;
  writeFileBytes(session: S, absPath: string, data: Uint8Array): Promise<void>;
}

export interface HomeSnapshotOpsOptions<S> {
  label: string;
  homeDir: string;
  homeTarPath: string;
  prunePaths: string[];
  store: HomeSnapshotStore;
  io: HomeSnapshotSessionIo<S>;
  partBytes?: number;
  timeoutMs?: number;
  prepareNetwork?: string;
  network?: TransferNetwork;
}

export const JOB_COMPUTER_SCOPE_PREFIX = "job-";
export const isJobComputerScope = (scope: string): boolean => scope.startsWith(JOB_COMPUTER_SCOPE_PREFIX);

export function homeRestoreFor<S>(
  scope: string | undefined,
  snapshots: HomeSnapshotOps<S> | undefined,
  hydrationPending?: boolean,
  pendingInstance = false,
) {
  if (scope && isJobComputerScope(scope)) return undefined;
  if (pendingInstance && hydrationPending === false) return undefined;
  if (pendingInstance && hydrationPending === undefined)
    throw new Error("Home restore intent is unknown; inspect the pending machine before retrying initialization");
  if (!snapshots || !scope) {
    if (hydrationPending) throw new Error("Incomplete home restore: portable snapshot storage unavailable");
    return undefined;
  }
  return (session: S) => snapshots.hydrateHome(scope, session);
}

export interface HomeSnapshotOps<S> {
  snapshotHome(scope: string, session: S): Promise<void>;
  hydrateHome(scope: string, session: S): Promise<boolean>;
}

function deadline(label: string, start: number, baseMs: number, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`${label}: invalid snapshot size ${bytes}`);
  const end = Math.min(
    start + MAX_SCOPE_LOCK_MS,
    Date.now() + baseMs + Math.ceil((bytes * 1000) / MEASURED_RELAY_BYTES_PER_SECOND),
  );
  return () => {
    const left = end - Date.now();
    if (left <= 0) throw new Error(`${label} exceeded ${end - start}ms`);
    return left;
  };
}

export function createHomeSnapshotOps<S>(opts: HomeSnapshotOpsOptions<S>): HomeSnapshotOps<S> {
  const { label, homeDir, homeTarPath, store, io } = opts;
  const baseMs = Math.min(opts.timeoutMs ?? PART_TIMEOUT_MS, PART_TIMEOUT_MS);
  const partBytes = opts.partBytes ?? SNAPSHOT_PART_BYTES;
  if (!Number.isSafeInteger(partBytes) || partBytes < S3_MIN_PART_BYTES || partBytes > S3_MAX_PART_BYTES)
    throw new Error(`${label} snapshot part size ${partBytes} is outside S3's 5 MiB to 5 GiB range`);
  const maxUploadBytes = S3_MAX_PARTS * partBytes;
  const archive = (script: string) => `trap 'if (( $? )); then ${stderrTail} >&2; fi' EXIT
(
${opts.prepareNetwork ?? ""}
${script}
) 2>"$d/stderr"`;

  async function transfer<T>(
    session: S,
    operation: string,
    action: (dir: string, run: (script: string, ms: number) => Promise<string>) => Promise<T>,
  ) {
    const dir = `${homeTarPath}.${randomUUID()}`;
    const run = async (script: string, ms: number) => {
      const result = await withTimeout(
        () =>
          io.runCommand(
            session,
            `bash -eo pipefail <<'QM_HOME'\nhome_mask=$(umask)\numask 077\nd=${shq(dir)}\n${script}\nQM_HOME`,
            ms,
          ),
        ms,
        operation,
      );
      if (result.exitCode !== 0)
        throw new Error(`${label} ${operation} failed (${result.exitCode}): ${transferDiagnostic(result.stderr)}`);
      return result.stdout;
    };
    const cleanup = (probe = "") =>
      run(`${probe}\nrm -rf -- "$d"`, 30_000).catch(swallowAs(`${label}-sandbox: ${operation} cleanup`, ""));
    let result: T;
    try {
      result = await action(dir, run);
    } catch (cause) {
      const detail = transferDiagnostic(await cleanup(`${stderrTail} || :`));
      if (!detail || errText(cause).includes(detail)) throw cause;
      throw new Error(`${errText(cause)}; ${label} ${operation} stderr: ${detail}`, { cause });
    }
    await cleanup();
    return result;
  }

  return {
    async snapshotHome(scope, session) {
      if (isJobComputerScope(scope)) return;
      const start = Date.now();
      await transfer(session, "snapshot", async (dir, run) => {
        const size = Number(await run(measureHomeArchive(homeDir, homeTarPath, opts.prunePaths), MAX_SCOPE_LOCK_MS));
        const left = deadline(`${label} snapshot`, start, baseMs, size);
        if (size > maxUploadBytes)
          throw new Error(
            `${label}: ${size} bytes exceeds S3 multipart capacity at ${partBytes} bytes per part (${maxUploadBytes} bytes)`,
          );
        const count = Math.ceil(size / partBytes);
        const upload = await store.createUpload(scope, AbortSignal.timeout(Math.min(baseMs, left())));
        try {
          const expiresIn = Math.ceil(left() / 1000);
          const urls: string[] = [];
          const indexes = Array.from({ length: count }, (_, i) => i);
          await withTimeout(
            () =>
              forEachConcurrent(indexes, SIGNING_CONCURRENCY, async (i) => {
                left();
                urls[i] = await upload.sign(i + 1, expiresIn, Math.min(partBytes, size - i * partBytes));
              }),
            left(),
            "snapshot signing",
          );
          const write = (file: string, data: Uint8Array) => io.writeFileBytes(session, `${dir}/${file}`, data);
          await withTimeout(() => write("urls", Buffer.from(urls.join("\n") + "\n")), left(), "snapshot URL delivery");
          await withUploadProxy(
            { network: opts.network, scope, url: urls[0]!, partMs: baseMs, left, write, run },
            (proxied) => run(archive(uploadHomeArchive(homeDir, partBytes, baseMs, proxied)), left()),
          );
          const data = await withTimeout(() => io.readFileBytes(session, `${dir}/tags`), left(), "snapshot receipts");
          await upload.complete(archiveReceipts(data, count), AbortSignal.timeout(Math.min(baseMs, left())));
        } catch (e) {
          await upload.abort().catch(swallowAs(`${label}-sandbox: snapshot upload abort`, undefined));
          throw e;
        }
      });
    },
    async hydrateHome(scope, session) {
      if (isJobComputerScope(scope)) return false;
      const start = Date.now();
      const stored = await store.open(scope, AbortSignal.timeout(baseMs));
      if (!stored) return false;
      const left = deadline(`${label} hydrate`, start, baseMs, stored.size);
      return transfer(session, "hydrate", async (dir, run) => {
        await run(`mkdir -p ${shq(homeDir)} && mkdir "$d"`, left());
        const config = await withTimeout(
          () => transferProxyConfig(opts.network, scope, stored.url, Math.min(baseMs, left())),
          left(),
          "hydrate proxy grant",
        );
        const request = `${config}url = ${JSON.stringify(stored.url)}\nheader = ${JSON.stringify(`If-Match: ${stored.etag}`)}\n`;
        await withTimeout(
          () => io.writeFileBytes(session, `${dir}/config`, Buffer.from(request)),
          left(),
          "hydrate URL delivery",
        );
        const restore = `${extractHomeArchive(homeDir, baseMs, left())}\n${endUnfinishedSessionsSh(homeDir)}`;
        const bytes = Number(await run(archive(restore), left()));
        if (bytes !== stored.size)
          throw new Error(`${label} hydrate: received ${bytes} bytes, expected ${stored.size}`);
        return true;
      });
    },
  };
}
