import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { dirname, join } from "node:path";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { swallowAs } from "../util/errors.ts";
import { asChunks, collectBytes, type ByteSource } from "../util/bytes.ts";
import { bodyToReadable, isNoSuchKey, s3Client, type S3Send } from "../persistence/s3.ts";

export type { ByteSource } from "../util/bytes.ts";

interface PutBytesResult {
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
}

export interface DurableByteStore {
  put(source: ByteSource, opts?: PutBytesOptions): Promise<PutBytesResult>;
  open(blobKey: string, range?: ByteRange): Promise<OpenBytes | null>;
  delete(blobKey: string): Promise<void>;
  abortAbandonedEdits?(claimedKeys: ReadonlySet<string>, olderThanMs: number): Promise<void>;
}

export class ByteSourceTooLargeError extends Error {
  constructor() {
    super("file exceeds the size limit");
    this.name = "ByteSourceTooLargeError";
  }
}

export const UPLOAD_BLOB_PREFIX = "files/uploads/";
const EDIT_BLOB_PREFIX = "files/edits/";
const BLOB_KEY = /^files\/(?:[0-9a-f]{64}|uploads\/(?:[0-9a-f]{32}\/)?[0-9a-f]{32}|edits\/[0-9a-f]{32}\/[0-9a-f]{32})$/;
const keyFor = (sha256: string): string => `files/${sha256}`;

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

function collect(source: ByteSource, maxBytes?: number): Promise<{ data: Buffer; sha256: string }> {
  return collectBytes(source, {
    ...(maxBytes != null ? { maxBytes } : {}),
    tooLarge: () => new ByteSourceTooLargeError(),
  });
}

export function createMemoryDurableByteStore(): DurableByteStore {
  const blobs = new Map<string, Buffer>();
  return {
    async put(source, opts) {
      if (opts?.blobKey !== undefined && !isEditBlobKey(opts.blobKey))
        throw new Error(`invalid edit blob key: ${opts.blobKey}`);
      const { data, sha256 } = await collect(source, opts?.maxBytes);
      const blobKey = opts?.blobKey ?? keyFor(sha256);
      if (!blobs.has(blobKey)) blobs.set(blobKey, data);
      return { blobKey, sizeBytes: data.length, sha256 };
    },
    async open(blobKey, range) {
      const hit = blobs.get(blobKey);
      if (!hit) return null;
      return { sizeBytes: hit.length, stream: Readable.from(range ? hit.subarray(range.start, range.end + 1) : hit) };
    },
    async delete(blobKey) {
      blobs.delete(blobKey);
    },
  };
}

export function createLocalDurableByteStore(dir: string): DurableByteStore {
  const base = join(dir, "files");
  let ensured: Promise<unknown> | null = null;
  const ensureDir = (): Promise<unknown> => (ensured ??= mkdir(base, { recursive: true }));

  return {
    async put(source, opts) {
      if (opts?.blobKey !== undefined && !isEditBlobKey(opts.blobKey))
        throw new Error(`invalid edit blob key: ${opts.blobKey}`);
      const explicitPath = opts?.blobKey ? join(base, opts.blobKey.slice("files/".length)) : null;
      const targetDir = explicitPath ? dirname(explicitPath) : base;
      if (explicitPath) await mkdir(targetDir, { recursive: true });
      else await ensureDir();
      const partPath = explicitPath ? `${explicitPath}.part` : join(targetDir, `${randomUUID()}.part`);
      try {
        const { sha256, sizeBytes } = await spoolBytes(source, partPath, opts?.maxBytes);
        const blobKey = opts?.blobKey ?? keyFor(sha256);
        await rename(partPath, join(base, blobKey.slice("files/".length)));
        return { blobKey, sizeBytes, sha256 };
      } finally {
        await rm(partPath, { force: true });
      }
    },

    async open(blobKey, range) {
      if (!BLOB_KEY.test(blobKey)) return null;
      const path = join(base, blobKey.slice("files/".length));
      let st;
      try {
        st = await stat(path);
      } catch (err) {
        if (err != null && typeof err === "object" && (err as { code?: string }).code === "ENOENT") return null;
        throw err;
      }
      if (!st.isFile()) return null;
      return { sizeBytes: st.size, stream: createReadStream(path, range) };
    },

    async delete(blobKey) {
      if (!BLOB_KEY.test(blobKey)) return;
      const targetPath = join(base, blobKey.slice("files/".length));
      await rm(targetPath, { force: true });
      if (isEditBlobKey(blobKey)) await rm(`${targetPath}.part`, { force: true });
    },
  };
}

export interface S3DurableByteOptions {
  bucket: string;
  region?: string;
  prefix?: string;
  _client?: S3Send;
}

export function createS3DurableByteStore(options: S3DurableByteOptions): DurableByteStore {
  const bucket = options.bucket;
  const prefix = options.prefix ?? "";
  const s3Key = (blobKey: string): string => prefix + blobKey;
  const client = options._client ?? s3Client(options.region);

  return {
    async put(source, opts) {
      const dir = await mkdtemp(join(tmpdir(), "qm-files-"));
      const path = join(dir, "upload");
      let uploadId: string | undefined;
      let Key: string | undefined;
      try {
        if (opts?.blobKey !== undefined && !isEditBlobKey(opts.blobKey))
          throw new Error(`invalid edit blob key: ${opts.blobKey}`);
        const { sha256, sizeBytes } = await spoolBytes(source, path, opts?.maxBytes);
        const blobKey = opts?.blobKey ?? keyFor(sha256);
        Key = s3Key(blobKey);
        if (sizeBytes === 0) {
          await client.send(new PutObjectCommand({ Bucket: bucket, Key, Body: Buffer.alloc(0) }));
        } else {
          const started = (await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key }))) as {
            UploadId?: string;
          };
          if (!started.UploadId) throw new Error("S3 did not return an upload ID");
          uploadId = started.UploadId;
          const parts: Array<{ ETag: string; PartNumber: number }> = [];
          const partSize = Math.max(16 * 1024 * 1024, Math.ceil(sizeBytes / 10000));
          for (let offset = 0; offset < sizeBytes; offset += partSize) {
            const length = Math.min(partSize, sizeBytes - offset);
            const body = createReadStream(path, { start: offset, end: offset + length - 1 });
            try {
              const done = (await client.send(
                new UploadPartCommand({
                  Bucket: bucket,
                  Key,
                  UploadId: uploadId,
                  PartNumber: parts.length + 1,
                  Body: body,
                  ContentLength: length,
                }),
              )) as { ETag?: string };
              if (!done.ETag) throw new Error("S3 did not return a part ETag");
              parts.push({ ETag: done.ETag, PartNumber: parts.length + 1 });
            } finally {
              body.destroy();
            }
          }
          await client.send(
            new CompleteMultipartUploadCommand({
              Bucket: bucket,
              Key,
              UploadId: uploadId,
              MultipartUpload: { Parts: parts },
            }),
          );
        }
        return { blobKey, sizeBytes, sha256 };
      } catch (error) {
        if (uploadId && Key)
          await client
            .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId: uploadId }))
            .catch(swallowAs("files: abort upload", undefined));
        throw error;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },

    async open(blobKey, range) {
      if (!BLOB_KEY.test(blobKey)) return null;
      let r: { Body?: unknown; ContentLength?: number; ContentRange?: string };
      try {
        r = (await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: s3Key(blobKey),
            ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
          }),
        )) as { Body?: unknown; ContentLength?: number; ContentRange?: string };
      } catch (err) {
        if (isNoSuchKey(err)) return null;
        throw err;
      }
      if (r.Body == null) return null;
      const sizeBytes = r.ContentRange ? Number(r.ContentRange.split("/")[1]) : (r.ContentLength ?? 0);
      return { sizeBytes, stream: bodyToReadable(r.Body) };
    },

    async delete(blobKey) {
      if (!BLOB_KEY.test(blobKey)) return;
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: s3Key(blobKey) }));
    },

    async abortAbandonedEdits(claimedKeys, olderThanMs) {
      const cutoff = Date.now() - olderThanMs;
      let keyMarker: string | undefined;
      let uploadMarker: string | undefined;
      do {
        const page = (await client.send(
          new ListMultipartUploadsCommand({
            Bucket: bucket,
            Prefix: s3Key(EDIT_BLOB_PREFIX),
            ...(keyMarker ? { KeyMarker: keyMarker } : {}),
            ...(uploadMarker ? { UploadIdMarker: uploadMarker } : {}),
          }),
        )) as {
          Uploads?: Array<{ Key?: string; UploadId?: string; Initiated?: Date }>;
          IsTruncated?: boolean;
          NextKeyMarker?: string;
          NextUploadIdMarker?: string;
        };
        for (const upload of page.Uploads ?? []) {
          if (!upload.Key || !upload.UploadId || !upload.Key.startsWith(prefix)) continue;
          const blobKey = upload.Key.slice(prefix.length);
          if (!isEditBlobKey(blobKey)) continue;
          const stale = upload.Initiated instanceof Date && upload.Initiated.getTime() <= cutoff;
          if (!claimedKeys.has(blobKey) && !stale) continue;
          try {
            await client.send(
              new AbortMultipartUploadCommand({ Bucket: bucket, Key: upload.Key, UploadId: upload.UploadId }),
            );
          } catch (err) {
            if (!isNoSuchUpload(err)) throw err;
          }
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
        uploadMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined;
        if (page.IsTruncated && !keyMarker && !uploadMarker) throw new Error("S3 omitted the next upload marker");
      } while (keyMarker || uploadMarker);
    },
  };
}

function isNoSuchUpload(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === "NoSuchUpload" || e.Code === "NoSuchUpload" || e.$metadata?.httpStatusCode === 404;
}

async function spoolBytes(
  source: ByteSource,
  path: string,
  maxBytes?: number,
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  async function* checked(): AsyncIterable<Uint8Array> {
    for await (const chunk of asChunks(source)) {
      sizeBytes += chunk.byteLength;
      if (maxBytes != null && sizeBytes > maxBytes) throw new ByteSourceTooLargeError();
      hash.update(chunk);
      yield chunk;
    }
  }
  await pipeline(Readable.from(checked()), createWriteStream(path, { flags: "wx", mode: 0o600 }));
  return { sha256: hash.digest("hex"), sizeBytes };
}
