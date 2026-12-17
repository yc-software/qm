import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createS3SnapshotStore } from "../src/sandbox/home-snapshot.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import { withoutTenant, withTenant } from "../src/tenants/context.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { snapshotClient } from "./support/snapshot-stores.ts";

const s3 = snapshotClient();
const Bucket = "test";
const store = createS3SnapshotStore({ bucket: Bucket, prefix: "modal-home", s3 });
const scope = "personal:U1";
const leaf = "personal%3AU1.tar";
const signal = () => AbortSignal.timeout(5000);

async function write(data: string) {
  const upload = await store.createUpload(scope, signal());
  const url = await upload.sign(1, 60);
  const result = await fetch(url, { method: "PUT", body: data });
  assert.ok(result.ok);
  await upload.complete([result.headers.get("etag")!], signal());
  return decodeURIComponent(new URL(url).pathname);
}

async function read() {
  const got = await store.open(scope, signal());
  if (!got) return null;
  const response = await fetch(got.url, { headers: { "If-Match": got.etag } });
  assert.ok(response.ok);
  return response.text();
}

test("signed snapshots for the same scope in two tenants never share an object", async () => {
  const first = randomUUID();
  const other = randomUUID();
  assert.equal(await withTenant(first, () => write("one")), `/test/modal-home/${first}/${leaf}`);
  assert.equal(await withTenant(other, read), null);
  assert.equal(await withTenant(other, () => write("two")), `/test/modal-home/${other}/${leaf}`);
  assert.equal(await withTenant(first, read), "one");
  assert.equal(await withTenant(other, read), "two");
});

test("home snapshot reads and writes fail closed when no tenant is bound", () =>
  withoutTenant(async () => {
    await assert.rejects(store.open(scope, signal()), /tenant/);
    await assert.rejects(store.createUpload(scope, signal()), /tenant/);
  }));

test("a pre-tenancy home is read back only by the sole tenant of a single-tenant core", async () => {
  await s3.send(new PutObjectCommand({ Bucket, Key: `modal-home/${leaf}`, Body: "legacy home" }));
  try {
    await bindBootTenant(async () => TEST_TENANT);
    assert.equal(await withTenant(TEST_TENANT, read), "legacy home");
    assert.equal(await withTenant(randomUUID(), read), null);
    await withTenant(TEST_TENANT, () => write("new home"));
    assert.equal(await withTenant(TEST_TENANT, read), "new home");
    await s3.send(new DeleteObjectCommand({ Bucket, Key: `modal-home/${TEST_TENANT}/${leaf}` }));
    assert.equal(await withTenant(TEST_TENANT, read), "legacy home");
    await bindBootTenant(async () => undefined);
    assert.equal(await withTenant(TEST_TENANT, read), null);
  } finally {
    await bindBootTenant(async () => TEST_TENANT);
  }
});
