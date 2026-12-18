import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeployGitStore } from "../src/deploy/deploy-git-store.ts";

test("git store batches blobs, reports missing ones, keeps executables and names symlinks", async () => {
  const store = createDeployGitStore({ repoRoot: mkdtempSync(join(tmpdir(), "git-store-files-")) });
  const binary = new Uint8Array([0, 10, 255, 10, 0, 49, 32, 98, 108, 111, 98, 10]);
  const files = [
    { path: "a.bin", data: binary },
    { path: "b.bin", data: binary },
    { path: "empty.txt", data: new Uint8Array() },
    { path: "text.txt", data: Buffer.from("hello\n") },
  ];
  const commit = await store.commit({ deploymentId: "d1", version: 1, files });
  const entries = await store.treeOf("d1", commit);
  const read = await store.filesIn("d1", entries);
  assert.deepEqual(
    read.map((f) => [f.path, Buffer.from(f.data).toString("hex")]),
    files.map((f) => [f.path, Buffer.from(f.data).toString("hex")]),
  );
  assert.deepEqual(await store.filesIn("d1", []), []);
  await assert.rejects(
    store.filesIn("d1", [{ ...entries[0]!, sha: "0".repeat(40), path: "gone.txt" }]),
    (err: Error) => err.message === `missing blob ${"0".repeat(40)} for gone.txt`,
  );
  const input = `100755 blob ${entries[0]!.sha}\tbin\n120000 blob ${entries[0]!.sha}\tlink\n`;
  const tree = execFileSync("git", ["--git-dir", await store.repoUrl("d1"), "mktree"], { input })
    .toString()
    .trim();
  await assert.rejects(store.treeOf("d1", tree), { message: "link is a symlink; symlinks are not deployable" });
  assert.equal(await store.refOf("d1", "refs/heads/none"), null);
  writeFileSync(join(await store.repoUrl("d1"), "config"), "[core");
  await assert.rejects(store.refOf("d1", "refs/heads/none"), /bad config/);
});

test("parallel source reads survive cache eviction", async (t) => {
  const repoRoot = mkdtempSync(join(tmpdir(), "git-source-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const store = createDeployGitStore({ repoRoot });
  const files = Array.from({ length: 24 }, (_, i) => ({ path: i + ".txt", data: "file " + i }));
  const commit = await store.commit({ deploymentId: "app", version: 1, files });
  for (const count of [24, 16, 24]) {
    await Promise.all(
      files.slice(0, count).map(async ({ path, data }) => {
        const chunk = await store.readChunk("app", commit, path, 0, 12);
        assert.deepEqual(chunk?.data, Buffer.from(data));
      }),
    );
  }
});
