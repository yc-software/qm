import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigAt, type QmConfig } from "../src/config.ts";
import {
  derivedTomlFor,
  derivedPluginTomlFor,
  flyLiveSessionCommand,
  flyS3ProbeCommand,
  flyUp,
  generatedTomlEnv,
  verifyLocalFlyTokens,
} from "../src/backends/fly.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";
import { fakeFly, flyConfig, repoRoot } from "./fly-fixture.ts";

const acmeStack = (): QmConfig => loadConfigAt(join(repoRoot, "deploy", "stacks", "acme", "qm.config.jsonc")).config;

test("Fly runs the live session smoke inside the private core machine", () => {
  assert.equal(flyLiveSessionCommand(), "node src/deployment/postdeploy-smoke.ts session http://127.0.0.1:8080");
});

test("a fly config's sandbox block rewrites the core fly.toml [env] (app, image, env literals)", () => {
  const cfg = {
    ...acmeStack(),
    sandbox: {
      app: "acme-sb",
      env: { TZ: "UTC" },
      secretEnv: ["COMPANY_API_TOKEN"],
    },
  };

  const core = derivedTomlFor(cfg, "core", repoRoot);
  assert.match(core, /FLY_RESIDENT_ENV_TZ = "UTC"/, "sandbox.env literal forwarded as FLY_RESIDENT_ENV_*");
  assert.doesNotMatch(
    core,
    /FLY_RESIDENT_ENV_COMPANY_API_TOKEN/,
    "secretEnv value/name must not be written to the toml",
  );

  const egress = derivedTomlFor({ ...cfg, services: ["core", "egress-proxy"] }, "egress-proxy", repoRoot);
  assert.doesNotMatch(egress, /FLY_RESIDENT_ENV_TZ/);
});

test("the fly target routes security screen proxy configuration only to core", () => {
  const screened: QmConfig = {
    ...acmeStack(),
    securityScreen: {
      mode: "observe",
      classifier: "proxy",
      provider: "example-screen",
      endpoint: "https://screen.example.test/classify",
    },
  };
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(generatedTomlEnv(derivedTomlFor(screened, "core", repoRoot))).filter(([name]) =>
        name.startsWith("SECURITY_SCREEN_"),
      ),
    ),
    {
      SECURITY_SCREEN_CLASSIFIER: "proxy",
      SECURITY_SCREEN_PROXY_ENDPOINT: "https://screen.example.test/classify",
      SECURITY_SCREEN_PROXY_PROVIDER: "example-screen",
    },
  );
  assert.deepEqual(
    Object.keys(generatedTomlEnv(derivedTomlFor(screened, "egress-proxy", repoRoot))).filter((name) =>
      name.startsWith("SECURITY_SCREEN_"),
    ),
    [],
  );
});

test("the fly target derives a plugin fly.toml wiring it to the core over 6PN", () => {
  const config = flyConfig({ appPrefix: "qm", plugins: [{ name: "linear" }] });
  const plugin: ResolvedPlugin = { name: "linear", kind: "image", image: "ghcr.io/x:1", env: { LINEAR_REGION: "us" } };
  const toml = derivedPluginTomlFor(config, plugin);

  assert.match(toml, /app = "qm-linear"/, "app is <appPrefix>-<name>");
  assert.match(toml, /primary_region = "sjc"/);
  assert.match(toml, /CORE_API_URL = "http:\/\/qm-core\.internal:8080"/, "plugin reaches core over 6PN");
  assert.match(toml, /CORE_ORG_ID = "acme"/);
  assert.match(toml, /PORT = "8080"/);
  assert.match(toml, /LINEAR_REGION = "us"/, "the entry's non-secret env is forwarded");
  assert.match(
    toml,
    /\[checks\.ready\][\s\S]*type = "tcp"[\s\S]*port = 8080/,
    "plugins declare a private TCP readiness check",
  );
  assert.doesNotMatch(toml, /CORE_SIGNING_SECRET/, "the source-auth secret must not be in the toml");
});

test("a plugin's entry env can override the injected wiring (entry env wins)", () => {
  const plugin: ResolvedPlugin = { name: "custom", kind: "source", env: { CORE_API_URL: "http://elsewhere:9000" } };
  assert.match(
    derivedPluginTomlFor(flyConfig({ appPrefix: "qm" }), plugin),
    /CORE_API_URL = "http:\/\/elsewhere:9000"/,
  );
});

test("a coreless plugin gets no core endpoint", () => {
  const plugin: ResolvedPlugin = { name: "signer", kind: "image", image: "ghcr.io/x:1", env: {}, coreAccess: false };
  const toml = derivedPluginTomlFor(flyConfig({ appPrefix: "qm" }), plugin);
  assert.doesNotMatch(toml, /CORE_API_URL/);
  assert.match(toml, /CORE_ORG_ID = "acme"/);
});

test("a plugin env value with quotes/backslashes is escaped into valid TOML", () => {
  const plugin: ResolvedPlugin = { name: "quoter", kind: "source", env: { JSON_CFG: '{"x":"y"}\\end' } };
  const toml = derivedPluginTomlFor(flyConfig({ appPrefix: "qm" }), plugin);
  assert.match(toml, /JSON_CFG = "\{\\"x\\":\\"y\\"\}\\\\end"/, "quotes and backslash are escaped");
});

test("--only rejects a name that is neither a service nor a plugin (before any Fly call)", async () => {
  const config = flyConfig({ appPrefix: "qm", plugins: [{ name: "linear", image: "ghcr.io/x:1" }] });
  const emptyDir = mkdtempSync(join(tmpdir(), "qm-fly-only-"));
  await assert.rejects(
    () => flyUp(config, emptyDir, { dryRun: true, only: ["nope"] }),
    /--only "nope" is not a service or plugin/,
  );
});

test("the Fly S3 probe runs as CommonJS and reports async failures with a failing exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-fly-s3-probe-"));
  try {
    const probe = spawnSync("sh", ["-c", flyS3ProbeCommand()], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.equal(probe.status, 1, probe.stderr);
    assert.doesNotMatch(probe.stderr, /SyntaxError/);
    assert.match(probe.stderr, /@aws-sdk\/client-s3|S3_BUCKET is missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared publisher authorization uses app-scoped access without organization listing", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-fly-app-token-"));
  const fake = fakeFly(dir, 'if (a !== "machines list -a acme-apps --json") process.exit(1);');
  try {
    verifyLocalFlyTokens(
      {
        ...acmeStack(),
        env: {
          core: {
            DEPLOY_PROVIDER: "fly",
            FLY_DEPLOY_SHARED_APP_NAME: "acme-apps",
          },
        },
      },
      new Map([["FLY_DEPLOY_API_TOKEN", "app-scoped-test-token"]]),
    );
    assert.equal(readFileSync(fake.log, "utf8").trim(), "machines list -a acme-apps --json");
  } finally {
    fake.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});
