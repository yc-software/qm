import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createSessionArchives, sweepExpiredArchives, type ArchiveExpiry } from "../src/harness/session-archive.ts";
import type { SandboxResource } from "../src/sandbox/sandbox-resources.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";

const owner = scopeId("channel", "C1");
const root = mkdtempSync(join(tmpdir(), "qm-archive-"));
const computer = {
  id: "box-1",
  backend: "box",
  ownerScopeId: owner,
  createdBy: "U1",
  name: "box",
  state: "ready",
  createdAt: "2026-01-01T00:00:00Z",
};
const thread = { type: "slack" as const, target: "C1:2.2", audienceScopeId: owner };
const requested = { ...computer, id: "box-3", origin: thread };
let clock = Date.now();

function archives(retentionDays: number) {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const deliveries = createMemoryDeliveryStore();
  const expiries = testMap<ArchiveExpiry>();
  const service = createSessionArchives({
    files,
    deliveries,
    expiries,
    retentionDays,
    webUrl: "https://qm.example",
    now: () => clock,
    sandbox: {
      provision: async () => ({ id: "box-1", rootDir: root }),
      run: async (_handle, command) => {
        const stdout = execFileSync("bash", ["-c", command], { env: { ...process.env, HOME: root } }).toString();
        return { stdout, stderr: "", code: 0, timedOut: false };
      },
      writeFile: async (_handle, path, data) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), data);
      },
      readFileBytes: async (_handle, path) => readFileSync(join(root, path)),
      teardown: async () => {},
    },
    computers: {
      getMany: async (ids) => [computer, requested].filter((c) => c.id === ids[0]) as SandboxResource[],
    },
    backends: {
      box: { releaseNotices: { authorized: (auth) => auth === "Bearer ok", logPaths: [`${root}/app.log`] } },
    },
    liveHarnessSessions: async () => [],
    collectorSource: async () => readFileSync("skills-seed/harness/scripts/collect-logs.mjs", "utf8"),
  });
  return { files, deliveries, service, sweep: () => sweepExpiredArchives({ files, expiries }, clock) };
}

test("an archive is saved once, linked in the thread, and deleted when its retention runs out", async () => {
  const { files, deliveries, service, sweep } = archives(90);
  const archive = {
    ownerScopeId: owner,
    createdBy: "U1",
    destination: { type: "slack" as const, target: "C1:1.1", audienceScopeId: owner },
    label: "speed up the investor page",
    body: { archiveId: randomUUID(), report: "# Session report", logs: Buffer.from("tarball").toString("base64") },
  };
  const first = await service.save(archive);
  assert.deepEqual(await service.save(archive), first);
  assert.equal(await text((await files.open(first.logs!.id))!.stream), "tarball");
  const posted = await deliveries.pending("slack");
  assert.equal(posted.length, 1);
  assert.ok(posted[0]!.text.includes(`(${first.report.url})`) && posted[0]!.text.includes(`(${first.logs!.url})`));

  assert.equal(await sweep(), 0);
  clock += 91 * 86_400_000;
  assert.equal(await sweep(), 1);
  assert.equal(await files.get(first.report.id), null);
  assert.equal(await files.get(first.logs!.id), null);
});

test("a release notice from the computer's provider saves its logs; anyone else is refused", async () => {
  const { files, deliveries, service, sweep } = archives(0);
  writeFileSync(join(root, "app.log"), "booted\nERROR password=hunter2hunter2 secret_key=topsecretvalue failed\n");
  assert.equal(await service.releaseNotice("box-1", "Bearer wrong", { reason: "idle" }), "unauthorized");
  assert.equal(await service.releaseNotice("box-2", "Bearer wrong", { reason: "idle" }), "unauthorized");
  assert.equal(await service.releaseNotice("box-2", "Bearer ok", { reason: "idle" }), "not_found");

  const saved = await service.releaseNotice("box-1", "Bearer ok", { reason: "idle" });
  assert.ok(typeof saved === "object");
  const report = await text((await files.open(saved.report.id))!.stream);
  assert.ok(report.includes("ERROR password=[redacted] secret_key=[redacted] failed"), report);
  assert.ok(saved.logs);
  assert.equal(await sweep(), 0);
  assert.equal((await deliveries.pending("slack")).length, 0);

  const linked = await service.releaseNotice("box-3", "Bearer ok", { reason: "idle" });
  assert.ok(typeof linked === "object");
  const posted = await deliveries.pending("slack");
  assert.deepEqual(
    posted.map((p) => p.destination.target),
    [thread.target],
  );
  assert.ok(posted[0]!.text.includes(`(${linked.report.url})`));

  assert.ok(await service.beforeRetire(requested as SandboxResource));
  assert.equal(await service.beforeRetire({ ...requested, backend: "plain" } as SandboxResource), undefined);
});
