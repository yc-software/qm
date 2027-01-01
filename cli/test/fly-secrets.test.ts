import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QmConfig } from "../src/config.ts";
import { flySecretsPush } from "../src/backends/fly.ts";
import { fakeFly, flyConfig, writeDotEnv } from "./fly-fixture.ts";

const RECORD_VALUES = (dir: string): string =>
  `const v = fs.readFileSync(0, "utf8"); fs.appendFileSync(${JSON.stringify(join(dir, "fly.log"))}, "value:" + v + "\\n");`;

async function pushSecrets(
  t: TestContext,
  config: QmConfig,
  script: (dir: string) => string,
  env: Record<string, string> = {},
  prepare: (dir: string) => void = () => {},
): Promise<{ calls: () => string; warnings: string[]; push: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "qm-fly-push-"));
  writeDotEnv(dir, env);
  prepare(dir);
  const fake = fakeFly(dir, script(dir));
  t.after(() => {
    fake.restore();
    rmSync(dir, { recursive: true, force: true });
  });
  const warnings: string[] = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", (msg: string) => void warnings.push(msg));
  return { calls: () => readFileSync(fake.log, "utf8"), warnings, push: () => flySecretsPush(config, dir) };
}

function withProcessEnv(t: TestContext, name: string, value: string): void {
  const prior = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

test("fly secrets push stages a dual-role secret under BOTH names on the core app", async (t) => {
  const config = flyConfig({
    services: ["core", "slack"],
    plugins: [{ name: "signer", image: "ghcr.io/acme/signer:1", coreAccess: false }],
    env: {},
    sandbox: { app: "acme-sb", secretEnv: ["ANTHROPIC_API_KEY", "COMPANY_TOKEN"] },
  });
  const run = await pushSecrets(
    t,
    config,
    (dir) =>
      `if (a === "secrets list -a acme-signer") console.log("CORE_API_URL digest\\nCORE_SIGNING_SECRET digest"); ${RECORD_VALUES(dir)}`,
    { ANTHROPIC_API_KEY: "k", COMPANY_TOKEN: "t", SLACK_BOT_TOKEN: "xoxb", SLACK_APP_TOKEN: "xapp" },
    (dir) => {
      mkdirSync(join(dir, "plugins", "srcplug"), { recursive: true });
      writeFileSync(join(dir, "plugins", "srcplug", "Dockerfile"), "FROM scratch\n");
    },
  );
  withProcessEnv(t, "ANTHROPIC_API_KEY", "proc-wins");
  await run.push();
  const calls = run.calls();
  assert.ok(calls.includes("secrets set --stage -a acme-core ANTHROPIC_API_KEY=-"), "plain name for the core process");
  assert.ok(
    calls.includes("secrets set --stage -a acme-core FLY_RESIDENT_ENV_ANTHROPIC_API_KEY=-"),
    "renamed variant forwarded into sandboxes",
  );
  assert.ok(calls.includes("secrets set --stage -a acme-core FLY_RESIDENT_ENV_COMPANY_TOKEN=-"));
  assert.ok(!calls.includes("-a acme-core COMPANY_TOKEN=-"), "a sandbox-only secret is not staged plain");
  assert.ok(
    calls.includes("secrets set --stage -a acme-core SLACK_BOT_TOKEN=-"),
    "virtual-service secrets stage plain on core",
  );
  assert.ok(
    calls.includes("secrets set --stage -a acme-srcplug CORE_SIGNING_SECRET=-"),
    "discovered source plugins get the signing secret",
  );
  assert.ok(calls.includes("apps create acme-core --org personal"), "the service app exists before secret staging");
  assert.ok(calls.includes("apps create acme-srcplug --org personal"), "source plugin apps are created too");
  assert.ok(calls.includes("apps create acme-signer --org personal"), "coreless plugin apps are created too");
  assert.ok(
    calls.includes("secrets unset --stage -a acme-signer CORE_API_URL CORE_SIGNING_SECRET"),
    "coreless plugins lose previously stored core access",
  );
  assert.ok(
    !calls.includes("secrets set --stage -a acme-signer CORE_SIGNING_SECRET"),
    "coreless plugins do not get the signing secret",
  );
  assert.ok(
    !calls.includes("apps create acme-sb --org personal"),
    "secret delivery never adopts or creates the separately managed sandbox registry app",
  );
  assert.ok(!calls.includes("-a acme-srcplug SLACK_BOT_TOKEN"), "other secrets do not fan out to plugins");
  assert.ok(calls.includes("value:k\n"), "the deployment .env wins over ambient process credentials");
  assert.ok(!calls.includes("value:proc-wins"), "ambient credentials do not replace deployment-scoped values");
});

test("fly secrets push warns that staged secrets are not live when machines are running", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({ sandbox: { app: "acme-sb" } }),
    () => `
if (a.startsWith("status -a acme-core")) console.log(JSON.stringify({ Machines: [{ id: "m1", state: "started" }] }));
else if (a.startsWith("secrets set ")) fs.readFileSync(0, "utf8");
`,
    { FLY_SANDBOX_API_TOKEN: "fly" },
  );
  await run.push();
  assert.ok(
    run.warnings.some((line) => line.includes("staged secrets are NOT live yet on acme-core")),
    run.warnings.join("\n"),
  );
  assert.ok(run.warnings.some((line) => line.includes("run `qm up`")));
});

test("fly secrets push stays quiet about staging when no machines are running", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({ sandbox: { app: "acme-sb" } }),
    () => `
if (a.startsWith("status -a")) console.log(JSON.stringify({ Machines: [] }));
else if (a.startsWith("secrets set ")) fs.readFileSync(0, "utf8");
`,
    { FLY_SANDBOX_API_TOKEN: "fly" },
  );
  await run.push();
  assert.ok(!run.warnings.some((line) => line.includes("staged secrets are NOT live")), run.warnings.join("\n"));
});

test("fly secrets push removes the disabled Fly app publisher token", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({ sandbox: { app: "acme-sb" } }),
    () => `
if (a === "secrets list -a acme-core") console.log("FLY_DEPLOY_API_TOKEN digest");
else if (a.startsWith("secrets set ")) fs.readFileSync(0, "utf8");
`,
  );
  await run.push();
  assert.match(run.calls(), /secrets unset --stage -a acme-core FLY_DEPLOY_API_TOKEN/);
});

test("fly secrets push falls back to an ambient secret when the scaffold entry is blank", async (t) => {
  const run = await pushSecrets(t, flyConfig(), RECORD_VALUES, { CORE_SIGNING_SECRET: "" });
  withProcessEnv(t, "CORE_SIGNING_SECRET", "ambient-signing-secret-that-is-long-enough");
  await run.push();
  assert.match(run.calls(), /value:ambient-signing-secret-that-is-long-enough/);
});

test("fly secrets push rejects weak signing keys before staging anything", async (t) => {
  const run = await pushSecrets(t, flyConfig(), () => "", { CORE_SIGNING_SECRET: "short" });
  await assert.rejects(run.push, /CORE_SIGNING_SECRET.*too short/);
  assert.equal(run.calls(), "");
});

test("fly secrets push refuses an unmarked pre-existing app", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({ sandbox: { app: "acme-sb" } }),
    () => `
if (a.startsWith("apps create")) console.log("already been taken");
else if (a.startsWith("apps list")) console.log(JSON.stringify([{ Name: "acme-core" }]));
else if (a.startsWith("secrets list")) console.log("CORE_SIGNING_SECRET");
else console.log("ok");`,
  );
  await assert.rejects(run.push, /already exists but is not marked as owned by this deployment/);
  assert.doesNotMatch(run.calls(), /CAPABILITY_SECRET=-/);
});

test("fly secrets push refuses a same-named app outside the configured Fly organization", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({ flyOrg: "operator-org", sandbox: { app: "acme-sb" } }),
    () => `
if (a.startsWith("apps create")) console.log("already been taken");
else if (a.startsWith("apps list")) console.log("[]");
else console.log("ok");`,
  );
  await assert.rejects(run.push, /app acme-core exists outside configured Fly organization operator-org/);
  assert.doesNotMatch(
    run.calls(),
    /secrets set --stage/,
    "no credential is delivered across the organization boundary",
  );
});

test("fly secrets push stages a secretEnv alias under its declared env name on its service's app", async (t) => {
  const run = await pushSecrets(
    t,
    flyConfig({
      secretEnv: { core: { DEPLOY_APPS_SESSION_SECRET: "PORTAL_SESSION_SECRET", EXTRA_API_KEY: "EXTRA_API_KEY" } },
    }),
    RECORD_VALUES,
    { ADMIN_GRANTS: "admin@example.com:org_admin", EXTRA_API_KEY: "extra-value" },
  );
  await run.push();
  const calls = run.calls();
  assert.ok(
    calls.includes("secrets set --stage -a acme-core PORTAL_SESSION_SECRET=-"),
    "core's front door keeps the plain delivery",
  );
  assert.ok(
    calls.includes("secrets set --stage -a acme-core DEPLOY_APPS_SESSION_SECRET=-"),
    "the alias delivers the stored value under its declared env name on core",
  );
  assert.ok(
    calls.includes("secrets set --stage -a acme-core EXTRA_API_KEY=-"),
    "config secretEnv extras stage on their service",
  );
  assert.ok(
    calls.includes(`value:${"portal-session".repeat(3)}`),
    "the aliased delivery pushes the store secret's value",
  );
});
