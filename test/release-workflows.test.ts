import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { SERVICE_NAMES } from "../cli/src/services.ts";

test("the release publishes images and bakes the browser engine into the sandbox base", () => {
  const workflow = readFileSync(".github/workflows/release-package.yml", "utf8");

  assert.doesNotMatch(workflow, /npm publish/);
  assert.deepEqual(parse(workflow).jobs.image.strategy.matrix.include.at(-1), {
    name: "sandbox-base",
    dockerfile: "fly/Dockerfile",
    "build-args": "INSTALL_BROWSER_ENGINE=1",
  });
  assert.match(workflow, /build-args: \|\n\s+\$\{\{ matrix\.build-args \}\}\n\s+GIT_SHA=\$\{\{ github\.sha \}\}/);
});

test("the release signs and verifies each image it pushes to the registry", () => {
  const workflow = readFileSync(".github/workflows/release-package.yml", "utf8");

  assert.match(workflow, /permissions:\s+contents: read\s+packages: write\s+id-token: write/);
  assert.match(
    workflow,
    /docker\/login-action@[^\n]+\s+with:\s+registry: ghcr\.io\s+username: \$\{\{ github\.actor \}\}\s+password: \$\{\{ github\.token \}\}/,
  );
  assert.match(workflow, /platforms: linux\/amd64\s+provenance: false/);
  assert.match(
    workflow,
    /image='ghcr\.io\/yc-software\/qm\/\$\{\{ matrix\.name \}\}@\$\{\{ steps\.build\.outputs\.digest \}\}'\s+cosign sign --yes "\$image"\s+cosign verify "\$image"/,
  );
  assert.ok(workflow.indexOf("docker/login-action") < workflow.indexOf("docker/build-push-action"));
  assert.ok(workflow.indexOf("docker/build-push-action") < workflow.indexOf("Sign exact image"));
});

test("the CLI package publishes publicly with provenance", () => {
  const manifest = JSON.parse(readFileSync("cli/package.json", "utf8")) as {
    private?: boolean;
    repository?: { url?: string; directory?: string };
    publishConfig?: { access?: string; provenance?: boolean };
    scripts?: Record<string, string>;
  };

  assert.equal(manifest.private, undefined);
  assert.equal(manifest.publishConfig?.access, "public");
  assert.equal(manifest.publishConfig?.provenance, true);
  assert.equal(manifest.repository?.url, "git+https://github.com/yc-software/qm.git");
  assert.equal(manifest.repository?.directory, "cli");
});

test("publishing the CLI is a separate, attested, main-only operation", () => {
  const workflow = readFileSync(".github/workflows/publish-cli.yml", "utf8");

  assert.match(workflow, /^ {2}workflow_dispatch:$/m);
  assert.match(workflow, /^ {2}workflow_call:$/m);
  assert.doesNotMatch(workflow, /^ {2}push:$/m);
  assert.doesNotMatch(workflow, /^ {2}pull_request:$/m);
  assert.match(workflow, /if: github\.repository == 'yc-software\/qm' && github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /permissions:\s+contents: read\s+id-token: write/);
  assert.match(workflow, /registry-url: https:\/\/registry\.npmjs\.org/);
  assert.match(workflow, /npm publish --provenance --access public/);
  assert.match(workflow, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.doesNotMatch(workflow, /packages: write/);
});

test("the published package pins real image digests, never the checked-in sentinel", () => {
  const workflow = readFileSync(".github/workflows/publish-cli.yml", "utf8");

  assert.ok(
    workflow.indexOf("Pin published image digests") < workflow.indexOf("npm publish"),
    "digests are resolved before the package is published",
  );
  assert.match(workflow, /printf '%s\\n' "\$out" > cli\/manifest\.json/);
  assert.match(workflow, /no published image for \$repo at \$IMAGES_REF/);
  assert.match(workflow, /\{63\}\$"\) \| not\)/);

  const sentinel = JSON.parse(readFileSync("cli/manifest.json", "utf8")) as {
    sandboxBase: string;
    services: Record<string, string>;
  };
  assert.deepEqual(Object.keys(sentinel.services), [...SERVICE_NAMES]);
  const refs = [sentinel.sandboxBase, ...Object.values(sentinel.services)];
  assert.ok(
    refs.every((ref) => ref.startsWith("registry.invalid/")),
    "the checked-in manifest stays a sentinel so a source checkout never pulls a stale digest",
  );
});

test("the release republishes nothing already on npm so a half-finished run can resume", () => {
  const workflow = readFileSync(".github/workflows/publish-cli.yml", "utf8");

  assert.match(workflow, /if npm view "@yc-software\/qm@\$version" version/);
  assert.ok(
    workflow.indexOf("npm view") < workflow.indexOf("npm publish --provenance"),
    "the already-published check guards the publish rather than following it",
  );
  assert.match(workflow, /manifest: \$\{\{ steps\.pin\.outputs\.manifest \}\}/);
});

test("one dispatchable workflow drives the whole release, main-only and in order", () => {
  const text = readFileSync(".github/workflows/release.yml", "utf8");
  const workflow = parse(text);

  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.match(text, /releases are cut from main; this run is on \$GITHUB_REF/);
  assert.ok(
    Object.keys(workflow.jobs).every((name) => workflow.jobs[name].if === undefined),
    "a non-main dispatch fails loudly instead of skipping every job and reporting green",
  );
  assert.equal(workflow.jobs.images.needs, "preflight");
  assert.equal(workflow.jobs.images.uses, "./.github/workflows/release-package.yml");
  assert.deepEqual(workflow.jobs.cli.needs, ["preflight", "images"]);
  assert.equal(workflow.jobs.cli.uses, "./.github/workflows/publish-cli.yml");
  assert.deepEqual(workflow.jobs.cli.with, { version: "${{ needs.preflight.outputs.version }}" });
  assert.deepEqual(workflow.jobs.release.needs, ["preflight", "cli"]);
  assert.deepEqual(workflow.concurrency, { group: "release", "cancel-in-progress": false });
});

test("the release refuses a commit whose latest CI/CD run did not pass", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");

  assert.equal(parse(workflow).jobs.preflight.permissions.actions, "read");
  assert.match(workflow, /actions\/workflows\/cicd\.yml\/runs\?head_sha=\$GITHUB_SHA/);
  assert.match(workflow, /"completed success "\*\)/);
  assert.ok(
    workflow.indexOf("Require a green CI/CD run") < workflow.indexOf("Resolve the release tag"),
    "the CI gate runs before the release is resolved or published",
  );
});

test("the release bumps its own version past everything already released", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");

  assert.match(workflow, /pkg=\$\(jq -r \.version cli\/package\.json\)/);
  assert.match(workflow, /cli\/package\.json version must be semver/);
  assert.match(workflow, /matching-refs\/tags\/v/);
  assert.match(workflow, /npm view @yc-software\/qm version/);
  assert.match(workflow, /version="\$major\.\$minor\.\$\(\(patch \+ 1\)\)"/);
  assert.match(workflow, /tag="v\$version"/);
  assert.match(workflow, /already exists; refusing to move it/);
  assert.ok(
    workflow.indexOf("already released") < workflow.indexOf("gh release create"),
    "the tag gate runs before anything is published",
  );
  assert.match(workflow, /gh release create "\$TAG"/);
  assert.match(workflow, /--generate-notes/);
  assert.match(workflow, /"images\.json#Pinned image digests"/);
});

test("the tag is created atomically at the released commit, never adopted from elsewhere", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");

  assert.match(
    workflow,
    /gh api "repos\/\$GITHUB_REPOSITORY\/git\/refs" \\\n\s+-f ref="refs\/tags\/\$TAG" -f sha="\$GITHUB_SHA"/,
  );
  assert.match(workflow, /--verify-tag/);
  assert.doesNotMatch(
    workflow,
    /--target/,
    "--target only names a commit when gh creates the tag itself, so a tag another actor raced in would silently win",
  );
  assert.ok(
    workflow.indexOf("git/refs") < workflow.indexOf("gh release create"),
    "the ref is created before the release so a duplicate tag fails the run",
  );
});

test("a resumed publish keeps npm only when it already pins the digests being released", () => {
  const workflow = readFileSync(".github/workflows/publish-cli.yml", "utf8");

  assert.match(workflow, /npm pack "@yc-software\/qm@\$version"/);
  assert.match(workflow, /tar -xzf "\$published\/\$tarball" -C "\$published" package\/manifest\.json/);
  assert.match(workflow, /is on npm pinning different image digests; bump the version/);
  assert.ok(
    workflow.indexOf("npm pack") < workflow.indexOf("keeping it"),
    "the published tarball is compared before the publish is skipped",
  );
});

test("only the tagging job may write to the repository", () => {
  const { jobs } = parse(readFileSync(".github/workflows/release.yml", "utf8"));

  const writers = Object.keys(jobs).filter((name) => jobs[name].permissions?.contents === "write");
  assert.deepEqual(writers, ["release"]);
  assert.equal(jobs.images.secrets, undefined);
});

test("images are signed from a main ref, so the pinned cosign identity keeps verifying", () => {
  const release = readFileSync(".github/workflows/release.yml", "utf8");
  const images = readFileSync(".github/workflows/release-package.yml", "utf8");

  assert.match(release, /^on:\n {2}workflow_dispatch:$/m);
  assert.doesNotMatch(release, /^ {2}push:$/m);
  assert.match(release, /if \[ "\$GITHUB_REF" != refs\/heads\/main \]/);
  assert.match(images, /--certificate-identity='[^']*release-package\.yml@refs\/heads\/main'/);
});
