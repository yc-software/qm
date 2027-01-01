import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { SERVICE_NAMES } from "../cli/src/services.ts";

type Step = { name?: string; uses?: string; run?: string };
type Job = {
  if?: string;
  needs?: string | string[];
  uses?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
};
const workflow = (name: string) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
const stepIndex = (job: Job, label: string) => {
  const index = job.steps!.findIndex((s) => (s.name ?? s.uses)?.startsWith(label));
  assert.ok(index >= 0, label);
  return index;
};

test("the release builds signed images from main and bakes the browser engine into the sandbox base", () => {
  const images = workflow("release-package");
  const job: Job = images.jobs.image;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(images.permissions, { contents: "read", packages: "write", "id-token": "write" });
  assert.deepEqual(images.jobs.image.strategy.matrix.include.at(-1), {
    name: "sandbox-base",
    dockerfile: "fly/Dockerfile",
    "build-args": "INSTALL_BROWSER_ENGINE=1",
  });
  const order = ["docker/login-action", "docker/build-push-action", "Sign exact image"].map((s) => stepIndex(job, s));
  assert.deepEqual(order, order.toSorted());
  const sign = job.steps![order[2]!]!.run!;
  assert.ok(sign.includes("cosign verify") && sign.includes("release-package.yml@refs/heads/main"));
});

test("publishing the CLI is a separate, main-only operation that pins real image digests", () => {
  const cli = workflow("publish-cli");
  const job: Job = cli.jobs.package;
  assert.deepEqual(Object.keys(cli.on).toSorted(), ["workflow_call", "workflow_dispatch"]);
  assert.equal(job.if, "github.repository == 'yc-software/qm' && github.ref == 'refs/heads/main'");
  assert.deepEqual(cli.permissions, { contents: "read", "id-token": "write" });
  assert.ok(stepIndex(job, "Pin published image digests") < stepIndex(job, "Publish"));

  const manifest = JSON.parse(readFileSync("cli/package.json", "utf8"));
  assert.equal(manifest.private, undefined);
  assert.deepEqual(manifest.publishConfig, { access: "public", provenance: true });
  const sentinel = JSON.parse(readFileSync("cli/manifest.json", "utf8")) as {
    sandboxBase: string;
    services: Record<string, string>;
  };
  assert.deepEqual(Object.keys(sentinel.services), [...SERVICE_NAMES]);
  assert.ok(
    [sentinel.sandboxBase, ...Object.values(sentinel.services)].every((ref) => ref.startsWith("registry.invalid/")),
    "the checked-in manifest stays a sentinel so a source checkout never pulls a stale digest",
  );
});

test("one dispatchable workflow drives the whole release from main, in order, with a single writer", () => {
  const release = workflow("release");
  const jobs: Record<string, Job> = release.jobs;
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  assert.deepEqual(release.concurrency, { group: "release", "cancel-in-progress": false });
  assert.ok(
    Object.values(jobs).every((job) => job.if === undefined),
    "a non-main dispatch fails loudly instead of skipping every job and reporting green",
  );
  assert.ok(jobs.preflight!.steps!.some((s) => s.run?.includes("refs/heads/main")));
  assert.equal(jobs.preflight!.permissions!.actions, "read");
  assert.ok(
    stepIndex(jobs.preflight!, "Require a green CI/CD run") < stepIndex(jobs.preflight!, "Resolve the release tag"),
  );
  assert.equal(jobs.images!.needs, "preflight");
  assert.equal(jobs.images!.uses, "./.github/workflows/release-package.yml");
  assert.deepEqual(jobs.cli!.needs, ["preflight", "images"]);
  assert.equal(jobs.cli!.uses, "./.github/workflows/publish-cli.yml");
  assert.deepEqual(jobs.release!.needs, ["preflight", "cli"]);
  assert.deepEqual(
    Object.keys(jobs).filter((name) => jobs[name]!.permissions?.contents === "write"),
    ["release"],
  );
  assert.equal(release.jobs.images.secrets, undefined);
});
