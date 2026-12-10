import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createS3DurableByteStore, editBlobKey } from "../src/files/durable-byte-store.ts";

test("S3 fallback streams large parts and aborts on transfer failure", async () => {
  let fail = false;
  const calls: string[] = [];
  const received: Buffer[] = [];
  const bytes = createS3DurableByteStore({
    bucket: "test",
    _client: {
      async send(command: any) {
        const name = command.constructor.name;
        calls.push(name);
        if (name === "CreateMultipartUploadCommand") return { UploadId: "id" };
        if (name === "UploadPartCommand") {
          assert.ok(command.input.Body instanceof Readable);
          if (fail) throw new Error("network down");
          for await (const chunk of command.input.Body) received.push(chunk);
          return { ETag: "etag" };
        }
        return {};
      },
    },
  });
  const input = Buffer.alloc(17 * 1024 * 1024, 0x31);
  const out = await bytes.put(Readable.from(input));
  assert.equal(out.sizeBytes, input.length);
  assert.equal(out.sha256, createHash("sha256").update(input).digest("hex"));
  assert.deepEqual(Buffer.concat(received), input);
  assert.equal(calls.filter((n) => n === "UploadPartCommand").length, 2);
  fail = true;
  await assert.rejects(bytes.put(Readable.from(Buffer.from("next"))), /network down/);
  assert.equal(calls.at(-1), "AbortMultipartUploadCommand");
});

test("S3 edit delete issues only DeleteObject and abortAbandonedEdits pages multipart cleanup", async () => {
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const claimed = editBlobKey(tenantId);
  const expired = editBlobKey(tenantId);
  const active = editBlobKey(tenantId);
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const bytes = createS3DurableByteStore({
    bucket: "test",
    prefix: "p/",
    _client: {
      async send(command: any) {
        const name = command.constructor.name;
        sent.push({ name, input: command.input });
        if (name === "CreateMultipartUploadCommand") return { UploadId: "u-put" };
        if (name === "UploadPartCommand") {
          for await (const chunk of command.input.Body) void chunk;
          return { ETag: "e1" };
        }
        if (name === "AbortMultipartUploadCommand" && command.input.UploadId === "u-expired")
          throw Object.assign(new Error("gone"), { name: "NoSuchUpload" });
        if (name === "ListMultipartUploadsCommand") {
          assert.equal(command.input.Prefix, "p/files/edits/");
          if (!command.input.KeyMarker)
            return {
              IsTruncated: true,
              NextKeyMarker: "m1",
              NextUploadIdMarker: "um1",
              Uploads: [
                { Key: `p/${claimed}`, UploadId: "u-claimed", Initiated: new Date() },
                { Key: "p/files/uploads/other", UploadId: "u-other", Initiated: new Date(0) },
              ],
            };
          return {
            IsTruncated: false,
            Uploads: [
              { Key: `p/${expired}`, UploadId: "u-expired", Initiated: new Date(Date.now() - 10_000) },
              { Key: `p/${active}`, UploadId: "u-active", Initiated: new Date() },
            ],
          };
        }
        return {};
      },
    },
  });
  const stored = await bytes.put(Readable.from(Buffer.from("hi")), { blobKey: claimed });
  assert.equal(stored.blobKey, claimed);
  sent.length = 0;
  await bytes.delete(claimed);
  assert.deepEqual(
    sent.map((c) => c.name),
    ["DeleteObjectCommand"],
  );
  sent.length = 0;
  await bytes.abortAbandonedEdits!(new Set([claimed]), 5_000);
  assert.deepEqual(
    sent.filter((c) => c.name === "AbortMultipartUploadCommand").map((c) => [c.input.Key, c.input.UploadId]),
    [
      [`p/${claimed}`, "u-claimed"],
      [`p/${expired}`, "u-expired"],
    ],
  );
  const broken = createS3DurableByteStore({
    bucket: "test",
    prefix: "p/",
    _client: {
      async send() {
        return { IsTruncated: true, Uploads: [] };
      },
    },
  });
  await assert.rejects(broken.abortAbandonedEdits!(new Set([claimed]), 5_000), /next upload marker/);
});
