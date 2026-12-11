import { assertDocumentListing, assertSharedRecordIdentity } from "./support/file-document-listing.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  ByteSourceTooLargeError,
  createLocalDurableByteStore,
  createMemoryDurableByteStore,
  editBlobKey,
  type DurableByteStore,
} from "../src/files/durable-byte-store.ts";
import { testTenant } from "./support/test-tenant.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { fileArtifactId, openAuthorizedArtifact, type PutFileInput } from "../src/files/file-artifact-store.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

let URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres file-artifact-store tests";

beforeEach(() => {
  if (URL) URL = testDatabaseUrl();
});

const owner = scopeId("channel", "C1");
const other = scopeId("personal", "U9");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x7f]);

function put(over: Partial<PutFileInput> = {}): PutFileInput {
  return {
    id: fileArtifactId("run-1", "out", 0),
    ownerScopeId: owner,
    createdBy: "U1",
    name: "flag.png",
    path: "artifacts/flag.png",
    mimetype: "image/png",
    data: PNG,
    direction: "out",
    createdInScope: owner,
    createdAt: 1000,
    ...over,
  };
}

test("pg put is an idempotent upsert by deterministic id (no dup, no byte re-store)", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  let putCount = 0;
  const counting = {
    put: (s: never, o: never) => {
      putCount++;
      return bytes.put(s, o);
    },
    open: bytes.open,
    delete: bytes.delete,
  };
  const store = createPostgresFileArtifactStore(URL!, counting as never);

  const first = await store.put(put());
  assert.equal(first.created, true);
  const second = await store.put(put({ name: "renamed.png" }));
  assert.equal(second.created, false);
  assert.equal(second.artifact.name, "flag.png", "existing row returned unchanged");
  assert.equal(putCount, 1, "no byte re-store on requeue");
  assert.equal((await store.listOwnedByScopes([owner])).files.length, 1);
});

test("pg listOwnedByScopes: recency DESC, scope-filtered, keyset-paginated", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "a", path: "p/a", data: Buffer.from("a"), createdAt: 100 }));
  await store.put(put({ id: "b", path: "p/b", data: Buffer.from("b"), createdAt: 200 }));
  await store.put(put({ id: "c", path: "p/c", data: Buffer.from("c"), createdAt: 300 }));
  await store.put(put({ id: "z", ownerScopeId: other, path: "p/z", data: Buffer.from("z"), createdAt: 999 }));

  assert.deepEqual(
    (await store.listOwnedByScopes([owner])).files.map((f) => f.id),
    ["c", "b", "a"],
  );
  const p1 = await store.listOwnedByScopes([owner], { limit: 2 });
  assert.deepEqual(
    p1.files.map((f) => f.id),
    ["c", "b"],
  );
  assert.ok(p1.nextCursor);
  const p2 = await store.listOwnedByScopes([owner], { limit: 2, cursor: p1.nextCursor! });
  assert.deepEqual(
    p2.files.map((f) => f.id),
    ["a"],
  );
  assert.equal(p2.nextCursor, undefined);
});

test("pg listOwnedByScopes: created-scope and enabled filters compose", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "a", path: "p/a", data: Buffer.from("a"), createdAt: 100 }));
  await store.put(put({ id: "b", ownerScopeId: other, path: "p/b", data: Buffer.from("b"), createdAt: 200 }));
  await store.put(put({ id: "c", path: "p/c", data: Buffer.from("c"), createdInScope: other, createdAt: 300 }));
  await store.put(put({ id: "d", ownerScopeId: other, path: "p/d", data: Buffer.from("d"), createdAt: 400 }));
  await store.setEnabled("d", false);

  const visible = await store.listOwnedByScopes([owner, other], { createdInScope: owner });
  assert.deepEqual(
    visible.files.map((f) => f.id),
    ["b", "a"],
  );
  const all = await store.listOwnedByScopes([owner, other], { createdInScope: owner, includeDisabled: true });
  assert.deepEqual(
    all.files.map((f) => f.id),
    ["d", "b", "a"],
  );
});

test("pg listOwnedByScopes: nameQuery is case-insensitive and treats wildcards as literals", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "a", name: "Quarterly Report.pdf", path: "p/a", data: Buffer.from("a"), createdAt: 100 }));
  await store.put(put({ id: "b", name: "notes.txt", path: "p/b", data: Buffer.from("b"), createdAt: 200 }));
  await store.put(put({ id: "c", name: "report-draft.txt", path: "p/c", data: Buffer.from("c"), createdAt: 300 }));
  await store.put(put({ id: "d", name: "100%_done.txt", path: "p/d", data: Buffer.from("d"), createdAt: 400 }));
  await store.put(put({ id: "e", name: "dir\\file.txt", path: "p/e", data: Buffer.from("e"), createdAt: 500 }));

  const hit = await store.listOwnedByScopes([owner], { nameQuery: "REPORT" });
  assert.deepEqual(
    hit.files.map((f) => f.id),
    ["c", "a"],
  );
  const literal = await store.listOwnedByScopes([owner], { nameQuery: "%_" });
  assert.deepEqual(
    literal.files.map((f) => f.id),
    ["d"],
    "% and _ match only themselves, not as SQL wildcards",
  );
  const backslash = await store.listOwnedByScopes([owner], { nameQuery: "dir\\file" });
  assert.deepEqual(
    backslash.files.map((f) => f.id),
    ["e"],
    "a literal backslash in the query matches itself",
  );
  assert.equal((await store.listOwnedByScopes([owner], { nameQuery: "missing" })).files.length, 0);
});

test("pg scoped file pages have a matching enabled recency index", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.listOwnedByScopes([owner], { createdInScope: owner });
  const pg = (await import("pg")).default;
  const raw = new pg.Pool({ connectionString: URL });
  try {
    const result = await raw.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'file_artifacts_scope_created'");
    assert.match(
      result.rows[0]?.indexdef ?? "",
      /\(created_in_scope, created_at DESC, id DESC\).*WHERE \(enabled = true\)/,
    );
  } finally {
    await raw.end();
  }
});

test("pg resolveByIds returns the shared set; disabled excluded", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "r1", path: "p/r1", data: Buffer.from("1") }));
  await store.put(put({ id: "r2", path: "p/r2", data: Buffer.from("2") }));

  assert.deepEqual(
    (await store.resolveByIds([{ ownerScopeId: owner, id: "r1" }])).map((f) => f.id),
    ["r1"],
  );
  await store.setEnabled("r1", false);
  assert.equal((await store.resolveByIds([{ ownerScopeId: owner, id: "r1" }])).length, 0);
});

test("pg open round-trips bytes; delete removes the ROW only", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await store.put(put({ id: "o1", direction: "out", path: "p/o1", data: PNG }));
  await store.put(put({ id: "i1", direction: "in", path: "p/i1", data: PNG }));

  const opened = await store.open("o1");
  assert.ok(opened);
  const chunks: Buffer[] = [];
  for await (const c of opened!.stream) chunks.push(c as Buffer);
  assert.deepEqual(Buffer.concat(chunks), PNG);

  await store.delete("o1");
  assert.equal(await store.get("o1"), null, "row gone");
  assert.ok(await store.open("i1"), "shared bytes survive (no inline byte delete)");
});

test("pg rows survive across store instances (no per-process cache to diverge)", { skip }, async () => {
  const writer = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  await writer.put(put({ id: "across", path: "p/across", data: Buffer.from("x"), createdAt: 5 }));
  const reader = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  assert.ok(await reader.get("across"));
});

test("pg document listing groups authorized copies before pagination", { skip }, async () => {
  await assertDocumentListing(createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore()));
});

test(
  "pg document listing keeps unknown hashes separate and picks deterministic representatives",
  { skip },
  async () => {
    const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
    for (const id of ["b", "a", "unknown-1", "unknown-2"]) await store.put(put({ id, path: id, createdAt: 100 }));
    const pg = (await import("pg")).default;
    const raw = new pg.Pool({ connectionString: URL });
    try {
      await raw.query("UPDATE file_artifacts SET sha256 = NULL WHERE id = ANY($1::text[])", [
        ["unknown-1", "unknown-2"],
      ]);
      assert.deepEqual(
        (await store.listDocuments([owner], [])).files.map((f) => f.id),
        ["unknown-2", "unknown-1", "a"],
      );
    } finally {
      await raw.end();
    }
  },
);
test("pg deletion fences recovery publication across fresh store instances", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  const first = createPostgresFileArtifactStore(URL!, bytes);
  const second = createPostgresFileArtifactStore(URL!, bytes);
  const { artifact } = await first.put(put());
  await second.delete(artifact.id);
  await assert.rejects(
    first.publish({ ...put(), blobKey: artifact.blobKey!, sizeBytes: artifact.sizeBytes, sha256: artifact.sha256 }),
    /deleted/,
  );
  assert.equal(await first.get(artifact.id, { includeDisabled: true }), null);
  assert.deepEqual((await first.listOwnedByScopes([owner])).files, []);
});

test("pg concurrent deletion and recovery publication always leave the file deleted", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  const first = createPostgresFileArtifactStore(URL!, bytes);
  const second = createPostgresFileArtifactStore(URL!, bytes);
  const { artifact } = await first.put(put());
  await Promise.allSettled([
    first.publish({ ...put(), blobKey: artifact.blobKey!, sizeBytes: artifact.sizeBytes, sha256: artifact.sha256 }),
    second.delete(artifact.id),
  ]);
  assert.equal(await first.get(artifact.id, { includeDisabled: true }), null);
});

test("pg concurrent first shares reuse one path generation and republish after deletion", { skip }, async () => {
  const bytes = createMemoryDurableByteStore();
  const first = createPostgresFileArtifactStore(URL!, bytes);
  const second = createPostgresFileArtifactStore(URL!, bytes);
  const input = { ...put(), reuseExistingPath: true };
  const initial = await Promise.all([
    first.put({ ...input, id: "share-one" }),
    second.put({ ...input, id: "share-two" }),
  ]);
  assert.equal(initial[0].artifact.id, initial[1].artifact.id);
  assert.equal(initial.filter((result) => result.created).length, 1);
  await first.delete(initial[0].artifact.id);
  const current = await second.put({ ...input, id: "share-three", data: Buffer.from("new content") });
  assert.equal(current.created, true);
  assert.equal(current.artifact.id, "share-three");
  assert.equal((await first.resolveByIds([{ ownerScopeId: owner, id: current.artifact.id }])).length, 1);
});

test("shared file refs authorize only the exact record ID", { skip }, async () => {
  await assertSharedRecordIdentity(createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore()));
});

test("pg stores mimetypes as parsed media types and anything unparseable as octet-stream", { skip }, async () => {
  const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
  const stored = async (key: string, mimetype: string) =>
    (await store.put(put({ id: fileArtifactId(key, "out", 0), mimetype }))).artifact.mimetype;
  assert.deepEqual(
    [
      await stored("smuggled", "text/plain, text/html"),
      await stored("control", "text/plain\u0001"),
      await stored("charset", "Text/CSV; charset=iso-8859-1"),
    ],
    ["application/octet-stream", "application/octet-stream", "text/csv;charset=iso-8859-1"],
  );
});

test(
  "pg edit blobs reclaim superseded, stale, failed, expired, and raw-deleted revisions while enforcing namespace isolation",
  { skip },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "qm-edit-reclaim-"));
    const pg = (await import("pg")).default;
    const raw = new pg.Pool({ connectionString: URL });
    try {
      const order: string[] = [];
      const baseBytes = createLocalDurableByteStore(dir);
      const bytes: DurableByteStore = {
        put: (...args) => baseBytes.put(...args),
        open: (...args) => baseBytes.open(...args),
        delete: async (key) => {
          order.push(`delete:${key}`);
          await baseBytes.delete(key);
        },
        abortAbandonedEdits: async (keys) => {
          order.push(`abort:${keys.size}`);
        },
      };
      const store = createPostgresFileArtifactStore(URL!, bytes);
      const { artifact: v1 } = await store.put(
        put({ id: "edit-reclaim-1", name: "a.md", path: "p/a.md", data: Buffer.from("v1") }),
      );
      const v2r = await store.replaceContent(
        testTenant,
        v1,
        { kind: "tags", blobKeys: [v1.blobKey!] },
        Buffer.from("v2"),
        64,
        "U1",
      );
      assert.equal(v2r.status, "ok");
      const v3r = await store.replaceContent(
        testTenant,
        v2r.artifact,
        { kind: "tags", blobKeys: [v2r.artifact.blobKey!] },
        Buffer.from("v3"),
        64,
        "U1",
      );
      assert.equal(v3r.status, "ok");
      const stale = await store.replaceContent(
        testTenant,
        v2r.artifact,
        { kind: "tags", blobKeys: [v2r.artifact.blobKey!] },
        Buffer.from("stale"),
        64,
        "U1",
      );
      assert.equal(stale.status, "stale");
      await assert.rejects(
        store.replaceContent(testTenant, v3r.artifact, { kind: "any" }, Buffer.from("0123456789"), 4, "U1"),
        ByteSourceTooLargeError,
      );
      await assert.rejects(
        store.publish({
          ...put({ id: "bad-edit-pub" }),
          blobKey: editBlobKey(testTenant.id),
          sizeBytes: 1,
          sha256: null,
        }),
        /private edit blob key/,
      );
      await assert.rejects(
        raw.query("INSERT INTO file_edit_blobs (tenant_id, blob_key, reclaim_after) VALUES ($1, $2, 0)", [
          testTenant.id,
          v1.blobKey,
        ]),
        /file_edit_blobs_key_namespace/,
      );
      await raw.query("UPDATE file_edit_blobs SET reclaim_after = 0");
      assert.ok((await store.reclaimBlobs!()) >= 3);
      assert.ok(await bytes.open(v1.blobKey!));
      assert.equal(await bytes.open(v2r.artifact.blobKey!), null);
      assert.ok(await bytes.open(v3r.artifact.blobKey!));
      const expired = await store.replaceContent(
        testTenant,
        v3r.artifact,
        { kind: "tags", blobKeys: [v3r.artifact.blobKey!] },
        (async function* () {
          await raw.query("UPDATE file_edit_blobs SET reclaim_after = 0");
          await raw.query("SELECT * FROM claim_reclaimable_file_edit_blobs()");
          yield Buffer.from("late");
        })(),
        64,
        "U1",
      );
      assert.equal(expired.status, "expired");
      const lateRows = await raw.query("SELECT blob_key, claim_token FROM file_edit_blobs");
      assert.equal(lateRows.rows.length, 1);
      assert.equal(lateRows.rows[0].claim_token, null);
      assert.equal(await store.reclaimBlobs!(), 1);
      assert.equal(await bytes.open(String(lateRows.rows[0].blob_key)), null);
      const crashedKey = editBlobKey(testTenant.id);
      const crashedPart = join(dir, `${crashedKey}.part`);
      await mkdir(join(dir, crashedKey.slice(0, crashedKey.lastIndexOf("/"))), { recursive: true });
      await writeFile(crashedPart, "partial");
      await raw.query("INSERT INTO file_edit_blobs (tenant_id, blob_key, reclaim_after) VALUES ($1, $2, 0)", [
        testTenant.id,
        crashedKey,
      ]);
      await raw.query("DELETE FROM file_artifacts WHERE id = $1", ["edit-reclaim-1"]);
      await raw.query("UPDATE file_edit_blobs SET reclaim_after = 0");
      order.length = 0;
      assert.equal(await store.reclaimBlobs!(), 2);
      assert.equal(order[0], "abort:2");
      assert.equal(await bytes.open(v3r.artifact.blobKey!), null);
      await assert.rejects(stat(crashedPart), { code: "ENOENT" });
      const drifted = await openAuthorizedArtifact(
        {
          open: async () => ({
            artifact: { ...v3r.artifact, ownerScopeId: scopeId("channel", "C999") },
            sizeBytes: 1,
            stream: Readable.from(Buffer.from("x")),
          }),
        },
        v3r.artifact,
      );
      assert.equal(drifted, null);
    } finally {
      await raw.end();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "pg listDocuments keeps edited files distinct by id while folding unedited identical uploads",
  { skip },
  async () => {
    const store = createPostgresFileArtifactStore(URL!, createMemoryDurableByteStore());
    const { artifact: notes } = await store.put(
      put({ id: "doc-notes", name: "notes.md", path: "p/notes.md", data: Buffer.from("alpha"), createdAt: 100 }),
    );
    const { artifact: plan } = await store.put(
      put({ id: "doc-plan", name: "plan.md", path: "p/plan.md", data: Buffer.from("beta"), createdAt: 200 }),
    );
    const { artifact: dup1 } = await store.put(
      put({ id: "doc-dup-1", name: "dup.md", path: "p/dup1.md", data: Buffer.from("same"), createdAt: 300 }),
    );
    await store.put(
      put({ id: "doc-dup-2", name: "dup.md", path: "p/dup2.md", data: Buffer.from("same"), createdAt: 400 }),
    );
    assert.deepEqual((await store.listDocuments([owner], [])).files.map((f) => f.id).sort(), [
      "doc-dup-1",
      "doc-notes",
      "doc-plan",
    ]);
    const matched = await store.replaceContent(
      testTenant,
      notes,
      { kind: "tags", blobKeys: [notes.blobKey!] },
      Buffer.from("beta"),
      64,
      "U1",
    );
    assert.equal(matched.status, "ok");
    assert.equal(matched.artifact.sha256, plan.sha256);
    const editedDup = await store.replaceContent(
      testTenant,
      dup1,
      { kind: "tags", blobKeys: [dup1.blobKey!] },
      Buffer.from("changed"),
      64,
      "U1",
    );
    assert.equal(editedDup.status, "ok");
    assert.deepEqual((await store.listDocuments([owner], [])).files.map((f) => f.id).sort(), [
      "doc-dup-1",
      "doc-dup-2",
      "doc-notes",
      "doc-plan",
    ]);
  },
);
