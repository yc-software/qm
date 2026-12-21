import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(cliDir, "..");
const bin = join(cliDir, "bin", "qm.ts");

function fakeFlyBin(dir: string): string {
  const binPath = join(dir, "fake-fly.cjs");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const cmd = args.join(" ");
if (process.env.FAKE_FLY_LOG) fs.appendFileSync(process.env.FAKE_FLY_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "apps" && args[1] === "create") {
  console.log("created");
} else if (args[0] === "apps" && args[1] === "list") {
  console.log("[]");
} else if (args[0] === "ips" && args[1] === "list") {
  console.log(JSON.stringify([{ Type: "v6" }, { Type: "shared_v4" }]));
} else if (args[0] === "secrets" && args[1] === "set") {
  console.log("staged");
} else if (args[0] === "secrets" && args[1] === "list") {
  console.log("ADMIN_GRANTS\\nANTHROPIC_API_KEY\\nAWS_ACCESS_KEY_ID\\nAWS_ENDPOINT_URL_S3\\nAWS_SECRET_ACCESS_KEY\\nCAPABILITY_SECRET\\nCONNECTOR_SECRET_KEY\\nCORE_SIGNING_SECRET\\nOIDC_CLIENT_ID\\nOIDC_CLIENT_SECRET\\nPORTAL_IDENTITY_SECRET\\nPORTAL_SESSION_SECRET\\nSKILL_SIGNING_SECRET\\nFLY_API_TOKEN\\nPUBLIC_API_URL\\n" + (process.env.FAKE_FLY_FRESH_PG ? "" : "DATABASE_URL\\n") + "SLACK_BOT_TOKEN\\nSLACK_APP_TOKEN");
} else if (args[0] === "mpg" && args[1] === "list") {
  console.log(process.env.FAKE_FLY_FRESH_PG ? "" : "pg-1 test-pg");
} else if (args[0] === "mpg" && args[1] === "create") {
  console.log("ID: pg-1");
} else if (args[0] === "mpg" && args[1] === "status") {
  if (process.env.FAKE_FLY_STATUS_FAIL) {
    console.log("postgresql://fly-user:secret@direct.pg-1.flympg.net/fly-db");
    console.error("postgresql://fly-user:secret@direct.pg-1.flympg.net/fly-db");
    process.exit(1);
  }
  console.log(JSON.stringify({ credentials: { pgbouncer_uri: "postgresql://fly-user:secret@pgbouncer.pg-1.flympg.net/fly-db" } }));
} else if (args[0] === "status" && args.includes("--json")) {
  console.log(JSON.stringify({ Machines: [{ id: "machine-core", config: { image: "registry.fly.io/source-core:v1" } }] }));
} else if (args[0] === "image" && args[1] === "show") {
  console.log(process.env.FAKE_FLY_NO_IMAGE_DIGEST ? "[]" : JSON.stringify([
    ...(process.env.FAKE_FLY_MIXED_IMAGES ? [{ MachineID: "machine-other", Registry: "registry.fly.io", Repository: "source-core", Tag: "v1", Digest: "sha256:${"b".repeat(64)}" }] : []),
    { MachineID: "machine-core", Registry: "registry.fly.io", Repository: "source-core", Tag: "v1", Digest: "sha256:${"a".repeat(64)}" },
  ]));
} else if (args[0] === "deploy") {
  console.log("deployed");
} else {
  console.error("unexpected fake fly command: " + cmd);
  process.exit(42);
}
`,
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

const acmeStack = join(repoRoot, "deploy", "stacks", "acme", "qm.config.jsonc");

function up(args: string[], env: Record<string, string> = {}, config = acmeStack) {
  const dir = mkdtempSync(join(tmpdir(), "qm-fly-up-"));
  const log = join(dir, "fly.log");
  const summary = join(dir, "summary.md");
  const result = spawnSync(process.execPath, [bin, "up", "--config", config, "--only", "core", ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    env: {
      ...process.env,
      FLY_BIN: fakeFlyBin(dir),
      FLY_API_TOKEN: "",
      FAKE_FLY_LOG: log,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const commands = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
    : [];
  return { ...result, commands, summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
}

function upOk(args: string[], env: Record<string, string> = {}, config = acmeStack) {
  const result = up(args, env, config);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("fly up emits phase timings and appends a GitHub step summary", () => {
  const { stdout, summary } = upOk(["--image-from", "source"]);
  const phases = stdout
    .split("\n")
    .filter((line) => line.includes("timing qm/core: "))
    .map((line) => line.slice(line.indexOf("timing qm/core: ") + 16, line.lastIndexOf(" ")));
  for (const phase of ["app ensure", "secret checks", "Postgres ensure", "current image lookup", "fly deploy"]) {
    assert.ok(phases.includes(phase), `${phase} missing from: ${stdout}`);
  }
  const rows = summary
    .split("\n")
    .filter((line) => line.startsWith("| qm | core | "))
    .map((line) => line.split("|")[3]!.trim());
  assert.deepEqual(rows, phases);
});

test("fly up can deploy a tagged image without consulting the source stack's running image", () => {
  const { stdout, commands } = upOk(
    ["--image-label", "sha123", "--image-repo-prefix", "qm"],
    {},
    join(repoRoot, "cli", "test", "fixtures", "imagefrom-stack.json"),
  );
  assert.match(stdout, /--image registry\.fly\.io\/qm-core:sha123/);
  assert.doesNotMatch(stdout, /current image lookup/);
  assert.equal(
    commands.some((args) => args[0] === "status" && args.includes("qm-core")),
    false,
  );
  assert.equal(
    commands.some(
      (args) => args[0] === "deploy" && args.includes("--image") && args.includes("registry.fly.io/qm-core:sha123"),
    ),
    true,
  );
});

test("fly image-from fails closed when Fly cannot resolve the running tag to a digest", () => {
  const result = up(["--image-from", "source"], { FAKE_FLY_NO_IMAGE_DIGEST: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /source-core did not report an immutable image digest/);
  assert.doesNotMatch(result.stdout, /fly deploy/);
});

test("fly image-from resolves by machine id during a mixed rollout", () => {
  const { commands } = upOk(["--image-from", "source"], { FAKE_FLY_MIXED_IMAGES: "1" });
  const deploy = commands.find((args) => args[0] === "deploy");
  assert.ok(deploy?.includes(`registry.fly.io/source-core@sha256:${"a".repeat(64)}`));
  assert.equal(deploy?.includes(`registry.fly.io/source-core@sha256:${"b".repeat(64)}`), false);
});

test("a fresh Fly deploy stages the direct Managed Postgres URL without attaching the pooled URL", () => {
  const { commands } = upOk(["--image-from", "source"], { FAKE_FLY_FRESH_PG: "1" });
  const directSecret = commands.findIndex(
    (args) => args[0] === "secrets" && args[1] === "set" && args.includes("DATABASE_URL=-"),
  );
  const deploy = commands.findIndex((args) => args[0] === "deploy");
  assert.ok(directSecret >= 0, "the direct DATABASE_URL is staged");
  assert.ok(deploy > directSecret, "the direct DATABASE_URL is staged before the first deploy");
  assert.equal(
    commands.some((args) => args[0] === "mpg" && args[1] === "attach"),
    false,
  );
});

test("Fly preserves an existing DATABASE_URL even when a same-name Managed Postgres cluster exists", () => {
  const { commands } = upOk(["--image-from", "source"]);
  assert.equal(
    commands.some((args) => args[0] === "mpg"),
    false,
  );
  assert.equal(
    commands.some((args) => args[0] === "secrets" && args[1] === "set" && args.includes("DATABASE_URL=-")),
    false,
  );
});

test("Fly redacts credential-bearing Managed Postgres status failures", () => {
  const result = up(["--image-from", "source"], { FAKE_FLY_FRESH_PG: "1", FAKE_FLY_STATUS_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /failed to read Managed Postgres connection details/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /fly-user|secret@|flympg\.net/);
});

test("fly up build-only pushes a tagged image without checking runtime deploy secrets", () => {
  const { stdout, commands } = upOk(["--build-only", "--image-label", "sha123"]);
  assert.match(stdout, /--build-only --push --image-label sha123/);
  assert.match(stdout, /image: qm-core -> registry\.fly\.io\/qm-core:sha123/);
  assert.equal(
    commands.some((args) => args[0] === "secrets" && args[1] === "list"),
    false,
  );
  assert.equal(
    commands.some((args) => args[0] === "secrets" && args[1] === "set"),
    true,
    "new apps receive only the ownership marker",
  );
  assert.equal(
    commands.some(
      (args) =>
        args[0] === "deploy" &&
        args.includes("--build-only") &&
        args.includes("--push") &&
        args.includes("--image-label"),
    ),
    true,
  );
});

test("fly up build-only dry-run plans without pushing an image", () => {
  const { stdout, commands } = upOk(["--build-only", "--image-label", "sha123", "--dry-run"]);
  assert.match(stdout, /Plan only\. To build images, run `qm up` \(or `npm run deploy --`\) with the original options/);
  assert.deepEqual(commands, []);
});
