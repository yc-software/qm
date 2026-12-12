import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QmConfig } from "../src/config.ts";
import { derivedPluginTomlFor, derivedTomlFor, flyCheckLive, generatedTomlEnv } from "../src/backends/fly.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";
import { fakeFly, flyConfig, repoRoot, S3_ENV } from "./fly-fixture.ts";

const LINEAR: ResolvedPlugin = { name: "linear", kind: "image", image: "ghcr.io/example/linear:1", env: {} };

const liveConfig = (overrides: Partial<QmConfig> = {}): QmConfig =>
  flyConfig({ publicUrl: "https://qm.example.test", env: { core: S3_ENV }, ...overrides });

const coreEnv = (config: QmConfig): Record<string, string> =>
  generatedTomlEnv(derivedTomlFor(config, "core", repoRoot));

const machine = (service: string, env: Record<string, string>, overrides: Record<string, unknown> = {}): unknown => ({
  id: `machine-${service}`,
  state: "started",
  region: "sjc",
  config: { image: "registry.fly.io/app@sha256:abc", env },
  ...overrides,
});

function liveFly(
  t: TestContext,
  machines: Record<string, unknown[]>,
  before = "",
): { dir: string; calls: () => string } {
  const dir = mkdtempSync(join(tmpdir(), "qm-fly-live-"));
  const apps = Object.keys(machines).map((service) => ({ Name: `acme-${service}` }));
  const fake = fakeFly(
    dir,
    `${before}
if (a.startsWith("apps list")) console.log(${JSON.stringify(JSON.stringify(apps))});
else if (a.startsWith("status")) {
  const app = process.argv[process.argv.indexOf("-a") + 1];
  console.log(JSON.stringify({ Machines: ${JSON.stringify(machines)}[app.slice("acme-".length)] }));
}
else if (a.startsWith("checks list")) console.log(JSON.stringify({ machine: [{ status: "passing" }] }));
else console.log("ok");`,
  );
  t.after(() => {
    fake.restore();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, calls: () => readFileSync(fake.log, "utf8") };
}

const check = (config: QmConfig, dir: string, report?: false): Promise<void> =>
  flyCheckLive(config, dir, { fetchImpl: async () => new Response("ok"), ...(report === false ? { report } : {}) });

test("fly live check requires deployed machines and a healthy public endpoint", async (t) => {
  const config = liveConfig({ services: ["core", "egress-proxy"] });
  const { dir, calls } = liveFly(t, {
    core: [machine("core", coreEnv(config))],
    "egress-proxy": [machine("egress-proxy", generatedTomlEnv(derivedTomlFor(config, "egress-proxy", repoRoot)))],
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => void lines.push(args.join(" ")));
  await flyCheckLive(config, dir, {
    fetchImpl: async (url) => {
      assert.equal(url, "https://qm.example.test/healthz");
      return new Response('{"ok":true}', { status: 200 });
    },
    report: false,
  });
  assert.deepEqual(lines, [], "JSON callers can suppress all human-readable live-check output");
  for (const app of ["acme-core", "acme-egress-proxy"]) {
    assert.ok(calls().includes(`status -a ${app} --json`));
  }
  assert.match(
    calls(),
    /machine exec -a acme-core machine-core .* --timeout 120/,
    "live readiness proves S3 from the running core",
  );
});

test("fly live readiness rejects the wrong organization identity, region, and rendered env", async (t) => {
  const { dir, calls } = liveFly(t, {
    core: [machine("core", { QM_DEPLOYMENT_ID: "qm-v2:other-org:acme:acme" }, { region: "ord" })],
  });
  await assert.rejects(
    () => check(liveConfig(), dir),
    (error: unknown) => {
      assert.match((error as Error).message, /lack deployment identity qm-v2:personal:acme:acme/);
      assert.equal((error as { clause?: string }).clause, "fly.live-readiness");
      return true;
    },
  );
  assert.doesNotMatch(calls(), /machine exec/, "an unowned core never receives the storage probe");
});

test("fly live readiness rejects the wrong region after deployment identity matches", async (t) => {
  const config = liveConfig();
  const { dir } = liveFly(t, { core: [machine("core", coreEnv(config), { region: "ord" })] });
  await assert.rejects(() => check(config, dir), /machine region is ord instead of sjc/);
});

test("fly live readiness rejects rendered environment drift after identity and region match", async (t) => {
  const config = liveConfig();
  const { dir } = liveFly(t, { core: [machine("core", { ...coreEnv(config), S3_BUCKET: "wrong-bucket" })] });
  await assert.rejects(() => check(config, dir), /rendered config drift \(machine 1 env S3_BUCKET\)/);
});

test("fly live readiness requires the generated TCP check for plugins", async (t) => {
  const config = liveConfig({ plugins: [{ name: "linear", image: LINEAR.image }] });
  const { dir, calls } = liveFly(t, {
    core: [machine("core", coreEnv(config))],
    linear: [machine("linear", generatedTomlEnv(derivedPluginTomlFor(config, LINEAR)))],
  });
  await assert.doesNotReject(() => check(config, dir, false));
  assert.match(
    calls(),
    /checks list -a acme-linear --json/,
    "plugin readiness is verified through its generated TCP check",
  );
});

test("fly live readiness rejects a plugin whose TCP check is not passing", async (t) => {
  const config = liveConfig({ plugins: [{ name: "linear", image: LINEAR.image }] });
  const { dir } = liveFly(
    t,
    {
      core: [machine("core", coreEnv(config))],
      linear: [machine("linear", generatedTomlEnv(derivedPluginTomlFor(config, LINEAR)))],
    },
    `if (a.startsWith("checks list") && a.includes("acme-linear")) { console.log(JSON.stringify({ machine: [{ status: "failing" }] })); process.exit(0); }`,
  );
  await assert.rejects(() => check(config, dir), /acme-linear: 1 health check not passing/);
});

test("fly live readiness fails when core cannot round-trip durable object storage", async (t) => {
  const config = liveConfig();
  const { dir } = liveFly(
    t,
    { core: [machine("core", coreEnv(config))] },
    `if (a.startsWith("machine exec")) { console.error("AccessDenied"); process.exit(1); }`,
  );
  await assert.rejects(() => check(config, dir), /S3 put\/get\/delete probe failed.*AccessDenied/s);
});

test("fly live readiness rejects a healthy machine on the wrong configured image digest", async (t) => {
  const config = liveConfig({
    env: { core: {} },
    imageOverrides: { core: `registry.fly.io/acme-core@sha256:${"a".repeat(64)}` },
  });
  const running = `registry.fly.io/acme-core@sha256:${"b".repeat(64)}`;
  const { dir } = liveFly(t, { core: [machine("core", {}, { config: { image: running, env: coreEnv(config) } })] });
  await assert.rejects(() => check(config, dir), /do not run configured image digest/);
});

test("fly live readiness resolves deployment tags to their immutable image digest", async (t) => {
  const digest = `sha256:${"a".repeat(64)}`;
  const config = liveConfig({ env: { core: {} }, imageOverrides: { core: `registry.fly.io/acme-core@${digest}` } });
  const image = "registry.fly.io/acme-core:deployment-123";
  const shown = [
    {
      MachineID: "machine-core",
      Registry: "registry.fly.io",
      Repository: "acme-core",
      Tag: "deployment-123",
      Digest: digest,
    },
  ];
  const { dir } = liveFly(
    t,
    { core: [machine("core", {}, { config: { image, env: coreEnv(config) } })] },
    `if (a.startsWith("image show")) { console.log(${JSON.stringify(JSON.stringify(shown))}); process.exit(0); }`,
  );
  await assert.doesNotReject(() => check(config, dir, false));
});

test("fly live check rejects stopped workloads even when the public endpoint responds", async (t) => {
  const { dir } = liveFly(t, {
    core: [machine("core", {}, { state: "stopped", config: { image: "registry.fly.io/app@sha256:abc" } })],
  });
  await assert.rejects(() => check(liveConfig(), dir), /machine state is stopped instead of started/);
});

test("fly live check rejects a configured workload with no deployed machine", async (t) => {
  const { dir } = liveFly(t, { core: [] });
  await assert.rejects(() => check(liveConfig(), dir), /acme-core: no deployed machine/);
});
