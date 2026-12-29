import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { saveSessionArchive } from "../src/harness/session-archive.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

test("a session archive saves its report and logs to Files and links both in the thread once", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const deliveries = createMemoryDeliveryStore();
  const archive = {
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    destination: { type: "slack" as const, target: "C1:1.1", audienceScopeId: scopeId("channel", "C1") },
    label: "speed up the investor page",
    body: { archiveId: randomUUID(), report: "# Session report", logs: Buffer.from("tarball").toString("base64") },
  };
  const deps = { files, deliveries, webUrl: "https://qm.example" };
  const first = await saveSessionArchive(deps, archive);
  const again = await saveSessionArchive(deps, archive);

  assert.deepEqual(again, first);
  assert.equal(await text((await files.open(first.logs!.id))!.stream), "tarball");
  assert.equal(await text((await files.open(first.report.id))!.stream), "# Session report");
  const posted = await deliveries.pending("slack");
  assert.equal(posted.length, 1);
  assert.ok(posted[0]!.text.includes(`(${first.report.url})`) && posted[0]!.text.includes(`(${first.logs!.url})`));
});
