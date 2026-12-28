import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { dirname, join } from "node:path";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { swallow, swallowAs } from "../util/errors.ts";
import { asChunks, collectBytes, type ByteSource } from "../util/bytes.ts";
import { isObj } from "../util/objects.ts";
import {
  bodyToReadable,
  isNoSuchKey,
  isNoSuchLifecycleConfiguration,
  s3Client,
  type S3Send,
} from "../persistence/s3.ts";
import { BLOB_ID } from "../auth/capability-token.ts";

export type { ByteSource } from "../util/bytes.ts";

export const MAX_BLOB_BYTES = 1_000_000_000;
export const MAX_STAGE_BLOB_BYTES = 12_000_000_000;
export const S3_PART_BYTES = 16 * 1024 * 1024;

export interface PutBytesResult {
  blobKey: string;
  sizeBytes: number;
  sha256: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

interface OpenBytes {
  sizeBytes: number;
  stream: Readable;
}

interface PutBytesOptions {
  maxBytes?: number;
  blobKey?: string;
  expectedSha256?: string;
}

export interface DurableByteStore {
  put(source: ByteSource, opts?: PutBytesOptions): Promise<PutBytesResult>;
  open(blobKey: string, range?: ByteRange): Promise<OpenBytes | null>;
  delete(blobKey: string): Promise<void>;
  sweep?(maxAgeMs: number): Promise<number>;
  ensureExpiry?(maxAgeDays: number): Promise<boolean>;
  abortAbandonedEdits?(claimedKeys: ReadonlySet<string>, olderThanMs: number): Promise<void>;
}

export class ByteSourceTooLargeError extends Error {
  constructor(what = "file") {
    super(`${what} exceeds the size limit`);
    this.name = "ByteSourceTooLargeError";
  }
}

export class BlobHashMismatchError extends Error {
  constructor() {
    super("blob content hash mismatch");
    this.name = "BlobHashMismatchError";
  }
}

export const UPLOAD_BLOB_PREFIX = "files/uploads/";
const EDIT_BLOB_PREFIX = "files/edits/";
const BLOB_KEY = /^files\/(?:[0-9a-f]{64}|uploads\/(?:[0-9a-f]{32}\/)?[0-9a-f]{32}|edits\/[0-9a-f]{32}\/[0-9a-f]{32})$/;
const keyFor = (sha256: string): string => `files/${sha256}`;

interface KeyFamily {
  pattern: RegExp;
  dir: string;
  what: string;
  transient: boolean;
}

const FILE_KEYS: KeyFamily = { pattern: BLOB_KEY, dir: "", what: "file", transient: false };

export const TRANSFER_KEYS: KeyFamily = { pattern: BLOB_ID, dir: "transfer/", what: "blob", transient: true };

export function uploadBlobKey(tenantId: string, id: string): string {
  return `${UPLOAD_BLOB_PREFIX}${tenantId.replaceAll("-", "")}/${id}`;
}

export function parseUploadBlobKey(blobKey: string): { tenantId?: string; id: string } | null {
  if (!blobKey.startsWith(UPLOAD_BLOB_PREFIX) || !BLOB_KEY.test(blobKey)) return null;
  const rest = blobKey.slice(UPLOAD_BLOB_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return { id: rest };
  const hex = rest.slice(0, slash);
  return {
    tenantId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    id: rest.slice(slash + 1),
  };
}

export function editBlobKey(tenantId: string): string {
  return `${EDIT_BLOB_PREFIX}${tenantId.replaceAll("-", "")}/${randomBytes(16).toString("hex")}`;
}

export function isEditBlobKey(blobKey: string): boolean {
  return blobKey.startsWith(EDIT_BLOB_PREFIX) && BLOB_KEY.test(blobKey);
}

function fixedKey(keys: KeyFamily, opts: PutBytesOptions | undefined): string | undefined {
  if (opts?.blobKey === undefined) return keys.transient ? randomBytes(16).toString("hex") : undefined;
  if (keys.transient || !isEditBlobKey(opts.blobKey)) throw new Error(`invalid edit blob key: ${opts.blobKey}`);
  return opts.blobKey;
}

function checkHash(opts: PutBytesOptions | undefined, sha256: string): void {
  if (opts?.expectedSha256 && opts.expectedSha256 !== sha256) throw new BlobHashMismatchError();
}

async function measure(
  source: ByteSource,
  keys: KeyFamily,
  opts: PutBytesOptions | undefined,
  sink: (chunks: AsyncIterable<Buffer>) => Promise<unknown>,
): Promise<{ sizeBytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  async function* chunks(): AsyncIterable<Buffer> {
    for await (const chunk of asChunks(source)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buf.length;
      if (opts?.maxBytes != null && sizeBytes > opts.maxBytes) throw new ByteSourceTooLargeError(keys.what);
      hash.update(buf);
      yield buf;
    }
  }
  await sink(chunks());
  return { sizeBytes, sha256: hash.digest("hex") };
}

const spool = (source: ByteSource, path: string, keys: KeyFamily, opts: PutBytesOptions | undefined) =>
  measure(source, keys, opts, (chunks) =>
    pipeline(Readable.from(chunks), createWriteStream(path, { flags: "wx", mode: 0o600 })),
  );

const isMissing = (err: unknown): boolean => isObj(err) && err.code === "ENOENT";

export function createMemoryDurableByteStore(keys: KeyFamily = FILE_KEYS): DurableByteStore {
  const blobs = new Map<string, { data: Buffer; at: number }>();
  const sweep = async (maxAgeMs: number): Promise<number> => {
    const cutoff = Date.now() - maxAgeMs;
    const stale = [...blobs].filter(([, blob]) => blob.at <= cutoff);
    for (const [blobKey] of stale) blobs.delete(blobKey);
    return stale.length;
  };
  return {
    async put(source, opts) {
      const fixed = fixedKey(keys, opts);
      const { data, sizeBytes, sha256 } = await collectBytes(source, {
        ...(opts?.maxBytes != null ? { maxBytes: opts.maxBytes } : {}),
        tooLarge: () => new ByteSourceTooLargeError(keys.what),
      });
      checkHash(opts, sha256);
      const blobKey = fixed ?? keyFor(sha256);
      if (!blobs.has(blobKey)) blobs.set(blobKey, { data, at: Date.now() });
      return { blobKey, sizeBytes, sha256 };
    },
    async open(blobKey, range) {
      const hit = blobs.get(blobKey)?.data;
      if (!hit) return null;
      return { sizeBytes: hit.length, stream: Readable.from(range ? hit.subarray(range.start, range.end + 1) : hit) };
    },
    async delete(blobKey) {
      blobs.delete(blobKey);
    },
    ...(keys.transient ? { sweep } : {}),
  };
}

export function createLocalDurableByteStore(dir: string, keys: KeyFamily = FILE_KEYS): DurableByteStore {
  const root = join(dir, keys.dir);
  const pathOf = (blobKey: string): string => join(root, blobKey);
  const sweep = async (maxAgeMs: number): Promise<number> => {
    const cutoff = Date.now() - maxAgeMs;
    const names = await readdir(root).catch((err: unknown) => {
      if (isMissing(err)) return [];
      throw err;
    });
    let removed = 0;
    for (const name of names) {
      try {
        if ((await stat(pathOf(name))).mtimeMs > cutoff) continue;
        await rm(pathOf(name), { force: true });
        removed++;
      } catch (err) {
        swallow("byte store: sweep entry", err);
      }
    }
    return removed;
  };
  return {
    async put(source, opts) {
      const fixed = fixedKey(keys, opts);
      const partPath = `${pathOf(fixed ?? keyFor(randomUUID()))}.part`;
      await mkdir(dirname(partPath), { recursive: true });
      try {
        const { sizeBytes, sha256 } = await spool(source, partPath, keys, opts);
        checkHash(opts, sha256);
        const blobKey = fixed ?? keyFor(sha256);
        await rename(partPath, pathOf(blobKey));
        return { blobKey, sizeBytes, sha256 };
      } finally {
        await rm(partPath, { force: true }).catch(swallowAs("byte store: partial-file cleanup", undefined));
      }
    },

    async open(blobKey, range) {
      if (!keys.pattern.test(blobKey)) return null;
      const path = pathOf(blobKey);
      const st = await stat(path).catch((err: unknown) => {
        if (isMissing(err)) return null;
        throw err;
      });
      if (!st?.isFile()) return null;
      return { sizeBytes: st.size, stream: createReadStream(path, range) };
    },

    async delete(blobKey) {
      if (!keys.pattern.test(blobKey)) return;
      await rm(pathOf(blobKey), { force: true });
      if (isEditBlobKey(blobKey)) await rm(`${pathOf(blobKey)}.part`, { force: true });
    },

    ...(keys.transient ? { sweep } : {}),
  };
}

interface S3Target {
  client: S3Send;
  bucket: string;
}

function multipartUpload({ client, bucket }: S3Target, Key: string) {
  let UploadId: string | undefined;
  const Parts: Array<{ ETag: string; PartNumber: number }> = [];
  return {
    isOpen: (): boolean => UploadId !== undefined,
    async part(Body: Buffer | Readable, ContentLength: number): Promise<void> {
      if (UploadId === undefined) {
        const created = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key }));
        if (!isObj(created) || typeof created.UploadId !== "string" || !created.UploadId)
          throw new Error("S3 did not return an upload ID");
        UploadId = created.UploadId;
      }
      const PartNumber = Parts.length + 1;
      const sent = await client.send(
        new UploadPartCommand({ Bucket: bucket, Key, UploadId, PartNumber, Body, ContentLength }),
      );
      if (!isObj(sent) || typeof sent.ETag !== "string" || !sent.ETag) throw new Error("S3 did not return a part ETag");
      Parts.push({ ETag: sent.ETag, PartNumber });
    },
    async complete(): Promise<void> {
      await client.send(
        new CompleteMultipartUploadCommand({ Bucket: bucket, Key, UploadId, MultipartUpload: { Parts } }),
      );
    },
    async abort(): Promise<void> {
      if (UploadId === undefined) return;
      await client
        .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId }))
        .catch(swallowAs(`leaked S3 multipart parts for ${Key} (upload ${UploadId})`, undefined));
    },
  };
}

function takeExact(pending: Buffer[], n: number): Buffer {
  const out = Buffer.allocUnsafe(n);
  let filled = 0;
  for (let head = pending[0]; head && filled < n; head = pending[0]) {
    const need = n - filled;
    if (head.length <= need) {
      head.copy(out, filled);
      filled += head.length;
      pending.shift();
    } else {
      head.copy(out, filled, 0, need);
      pending[0] = head.subarray(need);
      filled = n;
    }
  }
  return out;
}

async function uploadStream(s3: S3Target, Key: string, chunks: AsyncIterable<Buffer>): Promise<void> {
  const upload = multipartUpload(s3, Key);
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  try {
    for await (const chunk of chunks) {
      pending.push(chunk);
      pendingBytes += chunk.length;
      while (pendingBytes > S3_PART_BYTES) {
        await upload.part(takeExact(pending, S3_PART_BYTES), S3_PART_BYTES);
        pendingBytes -= S3_PART_BYTES;
      }
    }
    const tail = Buffer.concat(pending, pendingBytes);
    if (upload.isOpen()) {
      await upload.part(tail, tail.length);
      await upload.complete();
    } else await s3.client.send(new PutObjectCommand({ Bucket: s3.bucket, Key, Body: tail }));
  } catch (err) {
    await upload.abort();
    throw err;
  }
}

async function uploadFile(s3: S3Target, Key: string, path: string, sizeBytes: number): Promise<void> {
  if (sizeBytes === 0) {
    await s3.client.send(new PutObjectCommand({ Bucket: s3.bucket, Key, Body: Buffer.alloc(0) }));
    return;
  }
  const upload = multipartUpload(s3, Key);
  const partBytes = Math.max(S3_PART_BYTES, Math.ceil(sizeBytes / 10000));
  try {
    for (let start = 0; start < sizeBytes; start += partBytes) {
      const length = Math.min(partBytes, sizeBytes - start);
      const body = createReadStream(path, { start, end: start + length - 1 });
      try {
        await upload.part(body, length);
      } finally {
        body.destroy();
      }
    }
    await upload.complete();
  } catch (err) {
    await upload.abort();
    throw err;
  }
}

async function sweepObjects({ client, bucket }: S3Target, Prefix: string, maxAgeMs: number): Promise<number> {
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix, ...(token ? { ContinuationToken: token } : {}) }),
    );
    const listed: Record<string, unknown> = isObj(page) ? page : {};
    for (const obj of Array.isArray(listed.Contents) ? listed.Contents.filter(isObj) : []) {
      if (typeof obj.Key !== "string" || !obj.Key || !(obj.LastModified instanceof Date)) continue;
      if (obj.LastModified.getTime() > cutoff) continue;
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: obj.Key }));
      removed++;
    }
    token =
      listed.IsTruncated && typeof listed.NextContinuationToken === "string" ? listed.NextContinuationToken : undefined;
  } while (token);
  return removed;
}

async function expireObjects({ client, bucket }: S3Target, Prefix: string, maxAgeDays: number): Promise<boolean> {
  const RULE_ID = "qm-transfer-expiry";
  const current = await client
    .send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }))
    .catch((err: unknown) => {
      if (isNoSuchLifecycleConfiguration(err)) return null;
      throw err;
    });
  const rules = isObj(current) && Array.isArray(current.Rules) ? current.Rules : [];
  const days = Math.max(1, Math.ceil(maxAgeDays));
  await client.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: {
        Rules: [
          ...rules.filter((rule) => rule.ID !== RULE_ID),
          {
            ID: RULE_ID,
            Status: "Enabled",
            Filter: { Prefix },
            Expiration: { Days: days },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: days },
          },
        ],
      },
    }),
  );
  return true;
}

const isNoSuchUpload = (err: unknown): boolean =>
  isObj(err) &&
  (err.name === "NoSuchUpload" ||
    err.Code === "NoSuchUpload" ||
    (isObj(err.$metadata) && err.$metadata.httpStatusCode === 404));

async function abortEditUploads(
  { client, bucket }: S3Target,
  root: string,
  claimedKeys: ReadonlySet<string>,
  olderThanMs: number,
): Promise<void> {
  const cutoff = Date.now() - olderThanMs;
  let keyMarker: string | undefined;
  let uploadMarker: string | undefined;
  do {
    const page = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: root + EDIT_BLOB_PREFIX,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(uploadMarker ? { UploadIdMarker: uploadMarker } : {}),
      }),
    );
    const listed: Record<string, unknown> = isObj(page) ? page : {};
    for (const upload of Array.isArray(listed.Uploads) ? listed.Uploads.filter(isObj) : []) {
      if (typeof upload.Key !== "string" || typeof upload.UploadId !== "string" || !upload.UploadId) continue;
      if (!upload.Key.startsWith(root)) continue;
      const blobKey = upload.Key.slice(root.length);
      if (!isEditBlobKey(blobKey)) continue;
      const stale = upload.Initiated instanceof Date && upload.Initiated.getTime() <= cutoff;
      if (!claimedKeys.has(blobKey) && !stale) continue;
      await client
        .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: upload.Key, UploadId: upload.UploadId }))
        .catch((err: unknown) => {
          if (!isNoSuchUpload(err)) throw err;
        });
    }
    keyMarker = listed.IsTruncated && typeof listed.NextKeyMarker === "string" ? listed.NextKeyMarker : undefined;
    uploadMarker =
      listed.IsTruncated && typeof listed.NextUploadIdMarker === "string" ? listed.NextUploadIdMarker : undefined;
    if (listed.IsTruncated && !keyMarker && !uploadMarker) throw new Error("S3 omitted the next upload marker");
  } while (keyMarker || uploadMarker);
}

export interface S3DurableByteOptions {
  bucket: string;
  region?: string;
  prefix?: string;
  keys?: KeyFamily;
  _client?: S3Send;
}

export function createS3DurableByteStore(options: S3DurableByteOptions): DurableByteStore {
  const keys = options.keys ?? FILE_KEYS;
  const root = (options.prefix ?? "") + keys.dir;
  const s3: S3Target = { client: options._client ?? s3Client(options.region), bucket: options.bucket };
  const remove = (blobKey: string) =>
    s3.client.send(new DeleteObjectCommand({ Bucket: s3.bucket, Key: root + blobKey }));

  async function putStreamed(blobKey: string, source: ByteSource, opts: PutBytesOptions | undefined) {
    const measured = await measure(source, keys, opts, (chunks) => uploadStream(s3, root + blobKey, chunks));
    try {
      checkHash(opts, measured.sha256);
    } catch (err) {
      await remove(blobKey).catch(swallowAs("byte store: hash-mismatch cleanup", undefined));
      throw err;
    }
    return { blobKey, ...measured };
  }

  async function putSpooled(fixed: string | undefined, source: ByteSource, opts: PutBytesOptions | undefined) {
    const dir = await mkdtemp(join(tmpdir(), "qm-files-"));
    const path = join(dir, "upload");
    try {
      const measured = await spool(source, path, keys, opts);
      checkHash(opts, measured.sha256);
      const blobKey = fixed ?? keyFor(measured.sha256);
      await uploadFile(s3, root + blobKey, path, measured.sizeBytes);
      return { blobKey, ...measured };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    async put(source, opts) {
      const fixed = fixedKey(keys, opts);
      return keys.transient && fixed ? putStreamed(fixed, source, opts) : putSpooled(fixed, source, opts);
    },

    async open(blobKey, range) {
      if (!keys.pattern.test(blobKey)) return null;
      const got = await s3.client
        .send(
          new GetObjectCommand({
            Bucket: s3.bucket,
            Key: root + blobKey,
            ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
          }),
        )
        .catch((err: unknown) => {
          if (isNoSuchKey(err)) return null;
          throw err;
        });
      if (!isObj(got) || got.Body == null) return null;
      const total = typeof got.ContentRange === "string" ? got.ContentRange.split("/")[1] : got.ContentLength;
      return { sizeBytes: Number(total ?? 0), stream: bodyToReadable(got.Body) };
    },

    async delete(blobKey) {
      if (keys.pattern.test(blobKey)) await remove(blobKey);
    },

    ...(keys.transient
      ? {
          sweep: (maxAgeMs: number) => sweepObjects(s3, root, maxAgeMs),
          ensureExpiry: (maxAgeDays: number) => expireObjects(s3, root, maxAgeDays),
        }
      : {
          abortAbandonedEdits: (claimedKeys: ReadonlySet<string>, olderThanMs: number) =>
            abortEditUploads(s3, root, claimedKeys, olderThanMs),
        }),
  };
}
