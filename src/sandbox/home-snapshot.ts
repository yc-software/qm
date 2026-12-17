import { randomUUID } from "node:crypto";
import { basename } from "node:path/posix";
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
import { errMessage, swallow, swallowAs } from "../util/errors.ts";
import { forEachConcurrent, withTimeout } from "../util/async.ts";
import { isNoSuchKey, s3Client } from "../persistence/s3.ts";
import { displacedPruneGlobs } from "../credentials/resident-paths.ts";
import type { TeardownOptions } from "./sandbox.ts";
import { boundTenant } from "../tenants/context.ts";
import { bootTenant } from "../tenants/boot.ts";
import { transferProxyConfig, type TransferNetwork } from "./transfer-proxy.ts";

const SNAPSHOT_PART_BYTES = 64 * 1024 * 1024;
const S3_MAX_PARTS = 10_000;
const MAX_SNAPSHOT_UPLOAD_BYTES = S3_MAX_PARTS * SNAPSHOT_PART_BYTES;
const PART_TIMEOUT_MS = 10 * 60_000;
const MEASURED_RELAY_BYTES_PER_SECOND = 3 * 1024 * 1024;
const MAX_SCOPE_LOCK_MS = 60 * 60_000;
const SIGNING_CONCURRENCY = 8;
export const HOME_SNAPSHOT_PRUNE = [
  "./.cred-state*",
  ...displacedPruneGlobs(),
  "*/.cache",
  "./.npm/_cacache",
  "./.pnpm-store",
  "./.cargo/registry",
  "./go/pkg/mod",
  "*/node_modules",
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
      const { key, legacy } = keysFor(scope);
      for (const Key of [key, legacy]) {
        if (!Key) continue;
        const target = { Bucket, Key };
        const head = await s3.send(new HeadObjectCommand(target), { abortSignal }).catch((e: unknown) => {
          if (isNoSuchKey(e)) return null;
          throw e;
        });
        if (!head) continue;
        if (!head.ETag) throw new Error("S3 home snapshot missing ETag");
        const url = await getSignedUrl(s3, new GetObjectCommand({ ...target, IfMatch: head.ETag }), {
          expiresIn: PART_TIMEOUT_MS / 1000,
          signableHeaders: new Set(["if-match"]),
        });
        return { size: head.ContentLength ?? -1, etag: head.ETag, url };
      }
      return null;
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

export interface HomeSnapshotOps<S> {
  snapshotHome(scope: string, session: S): Promise<void>;
  hydrateHome(scope: string, session: S): Promise<boolean>;
}

function deadline(label: string, start: number, baseMs: number, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`${label}: invalid snapshot size ${bytes}`);
  if (bytes > MAX_SNAPSHOT_UPLOAD_BYTES)
    throw new Error(
      `${label}: ${bytes} bytes exceeds S3 multipart capacity at ${SNAPSHOT_PART_BYTES} bytes per part (${MAX_SNAPSHOT_UPLOAD_BYTES} bytes)`,
    );
  const end = start + Math.min(MAX_SCOPE_LOCK_MS, baseMs + Math.ceil((bytes * 1000) / MEASURED_RELAY_BYTES_PER_SECOND));
  return () => {
    const left = end - Date.now();
    if (left <= 0) throw new Error(`${label} exceeded ${end - start}ms`);
    return left;
  };
}

export function createHomeSnapshotOps<S>(opts: HomeSnapshotOpsOptions<S>): HomeSnapshotOps<S> {
  const { label, homeDir, homeTarPath, store, io } = opts;
  const baseMs = Math.min(opts.timeoutMs ?? PART_TIMEOUT_MS, PART_TIMEOUT_MS);
  const prunePaths = homeTarPath.startsWith(`${homeDir}/`)
    ? [...opts.prunePaths, `./${basename(homeTarPath)}*`]
    : opts.prunePaths;
  const prune = prunePaths.length ? `\\( ${prunePaths.map((p) => `-path ${shq(p)}`).join(" -o ")} \\) -prune -o ` : "";

  async function transfer<T>(
    session: S,
    operation: string,
    action: (dir: string, run: (script: string, ms: number) => Promise<string>) => Promise<T>,
  ) {
    const dir = `${homeTarPath}.${randomUUID()}`;
    const run = async (script: string, ms: number) => {
      const result = await withTimeout(
        () => io.runCommand(session, `bash -eo pipefail <<'QM_HOME'\numask 077\nd=${shq(dir)}\n${script}\nQM_HOME`, ms),
        ms,
        operation,
      );
      if (result.exitCode !== 0)
        throw new Error(`${label} ${operation} failed (${result.exitCode}): ${result.stderr.slice(0, 300)}`);
      return result.stdout.trim();
    };
    try {
      return await action(dir, run);
    } finally {
      await run('rm -rf -- "$d"', 30_000).catch(swallowAs(`${label}-sandbox: ${operation} cleanup`, undefined));
    }
  }

  const tar = 'tar --format=gnu --no-recursion --null -T "$d/list"';
  return {
    async snapshotHome(scope, session) {
      if (isJobComputerScope(scope)) return;
      const start = Date.now();
      await transfer(session, "snapshot", async (dir, run) => {
        const size = Number(
          await run(
            `mkdir "$d"
cd ${shq(homeDir)}
find . ${prune}\\( -type d ! -readable -prune \\) -o -print0 > "$d/list"
LC_ALL=C ${tar} --totals -cf /dev/null 2>&1 | awk '$1=="Total" {print $4; next} {print > "/dev/stderr"}'`,
            baseMs,
          ),
        );
        const left = deadline(`${label} snapshot`, start, baseMs, size);
        const partBytes = opts.partBytes ?? SNAPSHOT_PART_BYTES;
        const count = Math.ceil(size / partBytes);
        if (!Number.isSafeInteger(count) || count <= 0 || count > S3_MAX_PARTS)
          throw new Error(`${label} invalid S3 part count ${count}`);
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
          const config = await transferProxyConfig(opts.network, scope, urls[0]!, left());
          await withTimeout(
            () =>
              Promise.all([
                io.writeFileBytes(session, `${dir}/urls`, Buffer.from(urls.join("\n") + "\n")),
                ...(config ? [io.writeFileBytes(session, `${dir}/config`, Buffer.from(config))] : []),
              ]),
            left(),
            "snapshot URL delivery",
          );
          const filter = `set -e
cat > "$d/home.tar.part"
IFS= read -r url <&3
printf 'url = "%s"\\n' "$url" | curl -q --fail-with-body -sS ${config ? '-K "$d/config"' : ""} -K - --max-time ${Math.ceil(baseMs / 1000)} -T "$d/home.tar.part" -D "$d/headers" -o "$d/response" || {
  printf 'S3 part %s failed: ' "$FILE" >&2
  awk -F '[<>]' '{for(i=1;i<NF;i++)if($i=="Code")print $(i+1)}' "$d/response" >&2
  exit 1
}
LC_ALL=C awk 'tolower($1)=="etag:" {tag=$2} END{if(!tag){print "S3 part " ENVIRON["FILE"] " missing ETag" > "/dev/stderr";exit 1} print tag}' "$d/headers" >> "$d/tags"`;
          const sent = Number(
            await run(
              `${opts.prepareNetwork ?? ""}
cd ${shq(homeDir)}
export d
exec 3< "$d/urls"
${tar} -cf - | split -b ${partBytes} --numeric-suffixes=1 -a 5 --filter=${shq(filter)} - ''
wc -l < "$d/tags"`,
              left(),
            ),
          );
          const data = await withTimeout(() => io.readFileBytes(session, `${dir}/tags`), left(), "snapshot receipts");
          const tags = Buffer.from(data ?? [])
            .toString()
            .trim()
            .split("\n")
            .map((tag) => tag.trim());
          if (sent !== count || tags.length !== sent || tags.some((tag) => !tag.startsWith('"') || !tag.endsWith('"')))
            throw new Error(`${label} invalid snapshot ETags (${sent} parts)`);
          await upload.complete(tags, AbortSignal.timeout(Math.min(baseMs, left())));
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
        await run('mkdir "$d"', left());
        const config = await transferProxyConfig(opts.network, scope, stored.url, left());
        const request = `${config}url = ${JSON.stringify(stored.url)}\nheader = ${JSON.stringify(`If-Match: ${stored.etag}`)}\n`;
        await withTimeout(
          () => io.writeFileBytes(session, `${dir}/config`, Buffer.from(request)),
          left(),
          "hydrate URL delivery",
        );
        const bytes = Number(
          await run(
            `${opts.prepareNetwork ?? ""}
mkdir -p ${shq(homeDir)}
cd ${shq(homeDir)}
exec 3>&1
curl -q -fsS -K "$d/config" --speed-limit 1 --speed-time ${Math.ceil(baseMs / 1000)} --max-time ${Math.ceil(left() / 1000)} -o /dev/fd/4 -w '%{size_download}' 4>&1 >&3 | { tar -xBf -; cat >/dev/null; }`,
            left(),
          ),
        );
        if (bytes !== stored.size)
          throw new Error(`${label} hydrate: received ${bytes} bytes, expected ${stored.size}`);
        return true;
      });
    },
  };
}
