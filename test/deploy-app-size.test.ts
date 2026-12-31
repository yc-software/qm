import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployCurrentGitRef } from "../src/deploy/deploy-git-store.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";

function service(maxAppBytes?: number, failUpdate = false) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-app-size-"));
  let applies = 0;
  const store = createDeployStore(testDeployBackings({ git: { repoRoot: join(dir, "repos") } }));
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: store,
    provider: {
      profile: { managedScaleToZero: false, ...(maxAppBytes ? { maxAppBytes } : {}) },
      apply: async () => {
        applies++;
        if (failUpdate && applies === 2) throw new Error("provider rejected update");
        return { host: "127.0.0.1", port: 1 };
      },
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: join(dir, "deploy"),
  });
  return { deploy, store, applies: () => applies };
}

const owner = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "node server.js" };

test("a provider's app size cap rejects oversized publishes and redeploys before anything is applied", async () => {
  const { deploy, applies } = service(10);
  await assert.rejects(
    deploy.deploy({
      ...owner,
      files: [
        { path: "a.bin", data: new Uint8Array(6) },
        { path: "b.txt", data: "hello" },
      ],
    }),
    /^Error: the app is too large to publish: 11 bytes, maximum 10 bytes/,
  );
  assert.equal(applies(), 0);
  const d = await deploy.deploy({ ...owner, files: [{ path: "a.txt", data: "0123456789" }] });
  assert.equal(applies(), 1);
  await assert.rejects(
    deploy.redeploy(d.id, { entrypoint: "node server.js", files: [{ path: "a.txt", data: "0123456789!" }] }),
    /too large to publish: 11 bytes/,
  );
  assert.equal(applies(), 1);
});

for (const rejection of ["size cap", "provider apply", "applied version record"])
  test(`a Git push failing at ${rejection} preserves runtime provenance`, async (t) => {
    const failUpdate = rejection === "provider apply";
    const { deploy, store, applies } = service(rejection === "size cap" ? 10 : 11, failUpdate);
    const d = await deploy.deploy({ ...owner, files: [{ path: "a.txt", data: "0123456789" }] });
    const work = mkdtempSync(join(tmpdir(), "deploy-app-size-push-"));
    execFileSync("git", ["clone", "--quiet", (await deploy.gitRepoPath(d.id))!, work]);
    writeFileSync(join(work, "a.txt"), "0123456789!");
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-aqm", "big"], { cwd: work });
    const push = () =>
      deploy.pushGit(
        d.id,
        async () => {
          execFileSync("git", ["push", "--quiet", (await deploy.gitRepoPath(d.id))!, "HEAD:current"], { cwd: work });
          return { result: true, ok: true };
        },
        owner.createdBy,
        { publisherAuthority: true },
      );
    const stale = {
      deploymentId: d.id,
      commit: d.versions[0]!.commit!,
      entrypoint: owner.entrypoint,
      hot: false,
      savedBy: owner.createdBy,
      savedAt: Date.now(),
      reloads: 0,
    };
    if (failUpdate) {
      await store.putDraft(stale);
      await deploy.setAppConnectors(d.id, ["slack.com"], { createdBy: owner.createdBy, signOff: async () => true });
    }
    if (rejection === "applied version record") {
      t.mock.method(store, "setAppliedVersion", async () => {
        throw new Error("record failed");
      });
      await push();
      const unconfirmed = (await store.get(d.id))!;
      assert.equal(applies(), 2);
      assert.equal(unconfirmed.currentVersion, 2);
      assert.equal(unconfirmed.appliedVersion, 1);
      assert.equal(await store.refOf(d.id, deployCurrentGitRef), unconfirmed.versions[1]!.commit);
      return;
    }
    await push();
    assert.equal(applies(), failUpdate ? 2 : 1);
    const after = (await store.get(d.id))!;
    assert.equal(after.appliedVersion, 1);
    assert.equal(after.currentVersion, 1);
    assert.equal(after.versions.length, failUpdate ? 2 : 1);
    assert.equal(await store.refOf(d.id, deployCurrentGitRef), after.versions[0]!.commit);
    if (failUpdate) {
      assert.deepEqual(await store.draftOf(d.id), stale);
      await store.setCurrentVersion(d.id, 2);
      await store.putDraft({ ...stale, publishAt: Date.now() - 1 });
      assert.equal(await deploy.publishDueLiveEdits(), 0);
      const interrupted = (await store.draftOf(d.id))!;
      assert.equal(interrupted.publishAt, undefined);
      assert.equal(interrupted.commit, stale.commit);
      await store.setCurrentVersion(d.id, 1, undefined, "restore");
      assert.equal((await deploy.source(d.id))!.commit, stale.commit);
      await push();
      assert.equal(applies(), 3);
      assert.equal((await store.get(d.id))!.appliedVersion, 3);
      assert.equal(await store.refOf(d.id, deployCurrentGitRef), after.versions[1]!.commit);
      await store.putDraft(stale);
      assert.equal((await deploy.source(d.id))!.commit, after.versions[1]!.commit);
      await store.putDraft({ ...stale, publishAt: Date.now() - 1 });
      assert.equal(await deploy.publishDueLiveEdits(), 0, "a stale draft cannot replace the applied push");
      assert.equal(await store.draftOf(d.id), null);
      assert.equal((await store.get(d.id))!.currentVersion, 3);
      assert.deepEqual(
        (await store.get(d.id))!.connectors,
        ["slack.com"],
        "only the publisher push runs with the loan",
      );
      await store.putDraft({ ...stale, savedAt: stale.savedAt + 1, publishAt: Date.now() - 1 });

      await store.addVersionFromCommit(d.id, stale.commit);
      assert.equal(await deploy.publishDueLiveEdits(), 1, "finish an interrupted draft publication");
      assert.equal((await store.get(d.id))!.appliedVersion, 4);
    }
  });
