import { randomUUID } from "node:crypto";
import { basename } from "node:path/posix";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CAPABILITY_TTL_MS, EGRESS_PROXY_AUD, mintCapabilityToken } from "../auth/capability-token.ts";
import { shq } from "../util/shell.ts";
import { errMessage, swallow, swallowAs } from "../util/errors.ts";
import { withTimeout } from "../util/async.ts";
import { isNoSuchKey } from "../persistence/s3.ts";
import { displacedPruneGlobs } from "../credentials/resident-paths.ts";
import type { TeardownOptions } from "./sandbox.ts";
import { boundTenant } from "../tenants/context.ts";
import { bootTenant } from "../tenants/boot.ts";
import { forceThroughProxyEnv } from "./sandbox-env.ts";

const SNAPSHOT_PART_BYTES = 64 * 1024 * 1024;
const S3_MAX_PARTS = 10_000;
const S3_MAX_PART_BYTES = 5 * 1024 ** 3;
const PART_TIMEOUT_MS = 10 * 60_000;
const MIN_BYTES_PER_SECOND = 3 * 1024 * 1024;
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
  sign(part: number, expiresIn: number): Promise<string>;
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
  s3?: S3Client;
  leafFor?: (scope: string) => string;
}): HomeSnapshotStore {
  const s3 = opts.s3 ?? new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" });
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
        sign: (PartNumber, expiresIn) =>
          getSignedUrl(s3, new UploadPartCommand({ ...upload, PartNumber }), { expiresIn }),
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

interface HomeSnapshotOpsOptions<S> {
  label: string;
  homeDir: string;
  homeTarPath: string;
  prunePaths: string[];
  store: HomeSnapshotStore;
  io: HomeSnapshotSessionIo<S>;
  partBytes?: number;
  timeoutMs?: number;
  prepareNetwork?: string;
  network?: { egressProxyUrl?: string; capabilitySecret?: string; signingSecret?: string };
}

export const JOB_COMPUTER_SCOPE_PREFIX = "job-";
export const isJobComputerScope = (scope: string): boolean => scope.startsWith(JOB_COMPUTER_SCOPE_PREFIX);

interface HomeSnapshotOps<S> {
  snapshotHome(scope: string, session: S): Promise<void>;
  hydrateHome(scope: string, session: S): Promise<boolean>;
}

function deadline(label: string, start: number, baseMs: number, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`${label}: invalid snapshot size ${bytes}`);
  if (bytes > S3_MAX_PARTS * S3_MAX_PART_BYTES)
    throw new Error(`${label}: ${bytes} bytes exceeds S3 multipart capacity`);
  const end = start + Math.min(CAPABILITY_TTL_MS, baseMs + Math.ceil((bytes * 1000) / MIN_BYTES_PER_SECOND));
  return () => {
    const left = end - Date.now();
    if (left <= 0) throw new Error(`${label} exceeded ${end - start}ms`);
    return left;
  };
}

async function curlConfig(
  network: HomeSnapshotOpsOptions<unknown>["network"],
  scope: string,
  url: string,
  ttl: number,
) {
  if (!network?.egressProxyUrl) return "";
  const secret = network.capabilitySecret ?? network.signingSecret;
  if (!secret) throw new Error("Home snapshot proxy requires a capability secret");
  const token = await mintCapabilityToken(
    {
      actorId: "system:home-snapshot",
      scopeId: scope,
      aud: EGRESS_PROXY_AUD,
      egress: { allowedHosts: [new URL(url).hostname], denyPrivateNetworks: true },
      exp: Date.now() + ttl,
    },
    secret,
  );
  return `proxy = ${JSON.stringify(forceThroughProxyEnv(network.egressProxyUrl, token, {}).HTTPS_PROXY)}\nnoproxy = ""\n`;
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

  return {
    async snapshotHome(scope, session) {
      if (isJobComputerScope(scope)) return;
      const start = Date.now();
      await transfer(session, "snapshot", async (dir, run) => {
        const size = Number(
          await run(
            `mkdir "$d"
cd ${shq(homeDir)}
find . ${prune}\\( -type d ! -readable -prune \\) -o -fprint0 "$d/list" -printf '%s %p %l\\0' |
LC_ALL=C awk -v RS='\\0' '{n+=512+int(($1+511)/512)*512; if(length()>100)n+=1024+int((length()+1024)/512)*512} END{printf "%.0f\\n", n+11264}'`,
            baseMs,
          ),
        );
        const left = deadline(`${label} snapshot`, start, baseMs, size);
        const partBytes = Math.max(opts.partBytes ?? SNAPSHOT_PART_BYTES, Math.ceil(size / S3_MAX_PARTS));
        const count = Math.ceil(size / partBytes);
        const upload = await store.createUpload(scope, AbortSignal.timeout(Math.min(baseMs, left())));
        try {
          const expiresIn = Math.ceil(left() / 1000);
          const urls = await withTimeout(
            () => Promise.all(Array.from({ length: count }, (_, i) => upload.sign(i + 1, expiresIn))),
            left(),
            "snapshot signing",
          );
          const config = await curlConfig(opts.network, scope, urls[0]!, left());
          await withTimeout(
            () => io.writeFileBytes(session, `${dir}/urls`, Buffer.from(config + urls.join("\n") + "\n")),
            left(),
            "snapshot URL delivery",
          );
          const filter = `set -e
cat > "$d/home.tar.part"
IFS= read -r url <&3
printf 'url = "%s"\\n' "$url" | curl -q -fsS -K "$d/config" -K - --max-time ${Math.ceil(baseMs / 1000)} -T "$d/home.tar.part" -D "$d/headers" -o /dev/null
LC_ALL=C awk 'tolower($1)=="etag:" {tag=$2} END{if(!tag)exit 1; print tag}' "$d/headers" >> "$d/tags"`;
          const sent = Number(
            await run(
              `${opts.prepareNetwork ?? ""}
cd ${shq(homeDir)}
export d
exec 3< "$d/urls"
head -n ${config.split("\n").length - 1} <&3 > "$d/config"
tar --format=gnu --no-recursion --null -T "$d/list" -cf - | split -b ${partBytes} --filter=${shq(filter)}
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
          if (
            !sent ||
            sent > count ||
            tags.length !== sent ||
            tags.some((tag) => !tag.startsWith('"') || !tag.endsWith('"'))
          )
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
        const config = await curlConfig(opts.network, scope, stored.url, left());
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
