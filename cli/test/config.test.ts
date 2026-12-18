import { computedSecrets } from "../src/secrets.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_FILENAME,
  loadConfigAt,
  loadConfigInDir,
  localSandboxActive,
  readConfigOrgId,
  sandboxCoreEnv,
  securityScreenEnv,
  updateConfigStrings,
} from "../src/config.ts";
import { withConfig } from "./config-fixture.ts";
test("required fields: orgId, target, services (must include core), valid service names", () => {
  withConfig({ orgId: "" }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /"orgId" must be a lowercase DNS label/),
  );
  for (const orgId of ["../other", "ACME", "a/b", "-acme", "acme-"]) {
    withConfig({ orgId }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /"orgId" must be a lowercase DNS label/),
    );
  }
  withConfig({ target: "k8s" }, ({ path }) => assert.throws(() => loadConfigAt(path), /"target" must be/));
  withConfig({ services: undefined }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /"services" must be an array/),
  );
  withConfig({ services: ["slack"] }, ({ path }) => assert.throws(() => loadConfigAt(path), /must include "core"/));
  withConfig({ services: ["core", "nope"] }, ({ path }) => assert.throws(() => loadConfigAt(path), /unknown service/));
  withConfig({ services: ["core", "slack", "egress-proxy"] }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.deepEqual(config.services, ["core", "slack", "egress-proxy"]);
  });
  withConfig({ unknownField: "bad" }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /unknown top-level field "unknownField"/),
  );
  withConfig({ org_id: "acme" }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /unknown top-level field "org_id"/),
  );
  withConfig({ "//": "comment-key convention for plain-JSON configs" }, ({ path }) => {
    assert.ok(loadConfigAt(path).config);
  });
});

test("apiUrl must be an http(s) origin URL; the trailing slash is stripped", () => {
  withConfig({ apiUrl: "https://api.acme.example/" }, ({ path }) =>
    assert.equal(loadConfigAt(path).config.apiUrl, "https://api.acme.example"),
  );
  withConfig({}, ({ path }) => assert.equal(loadConfigAt(path).config.apiUrl, undefined));
  for (const apiUrl of [
    "",
    "not a url",
    "ftp://api.acme.example",
    "https://api.acme.example/v1",
    "https://api.acme.example?x=1",
    "https://user:pw@api.acme.example",
    "https://api.acme.example.",
  ]) {
    withConfig({ apiUrl }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /"apiUrl" must be a non-empty http\(s\) origin URL/),
    );
  }
});

test("publicUrl must be an http(s) origin URL on every target", () => {
  withConfig({ publicUrl: "https://acme.example/" }, ({ path }) =>
    assert.equal(loadConfigAt(path).config.publicUrl, "https://acme.example"),
  );
  for (const publicUrl of [
    "",
    "not a url",
    "ftp://acme.example",
    "https://acme.example/subpath",
    "https://acme.example?x=1",
    "https://user:pw@acme.example",
    "https://acme.example.",
  ]) {
    withConfig({ publicUrl }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /"publicUrl" must be a non-empty http\(s\) origin URL/),
    );
  }
});

test("botName and orgName are optional trimmed strings with length caps", () => {
  withConfig({}, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.botName, undefined);
    assert.equal(config.orgName, undefined);
  });
  withConfig({ botName: " straylight ", orgName: " Acme Corp " }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.botName, "straylight");
    assert.equal(config.orgName, "Acme Corp");
  });
  withConfig({ botName: "x".repeat(31) }, ({ path }) => assert.equal(loadConfigAt(path).config.botName?.length, 31));
  for (const botName of ["", "   ", 7, "x".repeat(32), "{{bot}}", "a<b>c", "bot\nX", 'a"b', "a\\b"]) {
    withConfig({ botName }, ({ path }) => assert.throws(() => loadConfigAt(path), /"botName" must be/));
  }
  for (const orgName of ["", 7, "x".repeat(41), "Acme {{Corp}}"]) {
    withConfig({ orgName }, ({ path }) => assert.throws(() => loadConfigAt(path), /"orgName" must be/));
  }
});

test("basePort must be a positive integer", () => {
  withConfig({ basePort: 9000 }, ({ path }) => assert.equal(loadConfigAt(path).config.basePort, 9000));
  withConfig({ basePort: -1 }, ({ path }) => assert.throws(() => loadConfigAt(path), /basePort/));
  withConfig({ basePort: 1.5 }, ({ path }) => assert.throws(() => loadConfigAt(path), /basePort/));
});

test("plugins: image is OPTIONAL (source plugins); env attaches to either; bad image rejected", () => {
  withConfig({ plugins: [{ name: "intercom", env: { INTERCOM_REGION: "us" } }] }, ({ path }) => {
    const { config } = loadConfigAt(path);
    const p0 = config.plugins[0]!;
    assert.equal(p0.name, "intercom");
    assert.equal(p0.image, undefined);
    assert.deepEqual(p0.env, { INTERCOM_REGION: "us" });
  });
  withConfig({ plugins: [{ name: "linear", image: "ghcr.io/acme/linear:1" }] }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.plugins[0]!.image, "ghcr.io/acme/linear:1");
  });
  withConfig({ plugins: [{ name: "signer", image: "ghcr.io/acme/signer:1", coreAccess: false }] }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.plugins[0]!.coreAccess, false);
  });
  withConfig({ plugins: [{ name: "signer", coreAccess: "no" }] }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /coreAccess must be a boolean/),
  );
  for (const name of ["CORE_API_URL", "CORE_SIGNING_SECRET"]) {
    withConfig({ plugins: [{ name: "signer", coreAccess: false, env: { [name]: "forbidden" } }] }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), new RegExp(`cannot declare ${name} when coreAccess is false`)),
    );
    withConfig({ plugins: [{ name: "signer", coreAccess: false, secrets: [{ name }] }] }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), new RegExp(`cannot declare ${name} when coreAccess is false`)),
    );
  }
  withConfig({ plugins: [{ name: "x", image: "" }] }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /image must be a non-empty string/),
  );
  withConfig({ plugins: [{ name: "core" }] }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /collides with a built-in/),
  );
  withConfig({ plugins: [{ name: "a" }, { name: "a" }] }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /duplicate plugin name/),
  );
});

test("env (per-service) and imageOverrides validate by service name", () => {
  withConfig({ env: { core: { PUBLIC_WEB_URL: "http://x" } }, imageOverrides: { core: "ghcr.io/x:1" } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.deepEqual(config.env.core, { PUBLIC_WEB_URL: "http://x" });
    assert.equal(config.imageOverrides.core, "ghcr.io/x:1");
  });
  withConfig({ env: { nope: {} } }, ({ path }) => assert.throws(() => loadConfigAt(path), /unknown service/));
  withConfig({ env: { core: { S3_PREFIX: "core/" } } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.env.core?.S3_PREFIX, "core/");
  });
});

test("listen ports are managed consistently across deployment targets", () => {
  withConfig({ env: { core: { PORT: "9000" } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /env\.core\.PORT.*managed/);
  });
  withConfig({ plugins: [{ name: "linear", env: { PORT: "9000" } }] }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /plugins\[0\]\.env\.PORT.*managed/);
  });
});

test("model, skills, and the fly keys parse onto the config", () => {
  withConfig({ model: "claude-opus-4-8", skills: ["./skills/support"] }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.model, "claude-opus-4-8");
    assert.deepEqual(config.skills, ["./skills/support"]);
  });
  withConfig(
    { target: "fly", appPrefix: "qm", region: "sjc", flyOrg: "personal", imageFrom: "qm", deployAppPrefix: "qm-d" },
    ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.equal(config.appPrefix, "qm");
      assert.equal(config.region, "sjc");
      assert.equal(config.flyOrg, "personal");
      assert.equal(config.imageFrom, "qm");
      assert.equal(config.deployAppPrefix, "qm-d");
    },
  );
});

test("custom portal issuers require an HTTPS JWKS URI on Fly", () => {
  withConfig(
    {
      target: "fly",
      services: ["core"],
      env: { core: { OIDC_ISSUER: "https://auth.example.com" } },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /env\.core\.OIDC_JWKS_URI/),
  );
});

test("core's front door port is managed, and core-hosted services may not disagree with core's env", () => {
  for (const [field, value] of [
    ["env", "9000"],
    ["secretEnv", "SOME_SECRET"],
  ] as const) {
    for (const service of ["core", "auth", "slack"]) {
      for (const name of ["PORT", "PUBLIC_PORT"]) {
        withConfig(
          {
            services: ["core", "auth", "slack"],
            env: { auth: { AUTH_EMAIL_TRANSPORT: "resend", AUTH_ALLOWED_EMAIL_DOMAIN: "acme.example" } },
            [field]: { [service]: { [name]: value } },
          },
          ({ path }) =>
            assert.throws(
              () => loadConfigAt(path),
              new RegExp(`"${field}\\.${service}\\.${name}" is managed by the deployment target`),
            ),
        );
      }
    }
  }
  withConfig({ services: ["core", "slack"], env: { core: { SHARED: "a" }, slack: { SHARED: "b" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /env\.slack\.SHARED and env\.core\.SHARED set different values/),
  );
  withConfig({ services: ["core", "slack"], env: { core: { SHARED: "a" }, slack: { SHARED: "a" } } }, ({ path }) =>
    assert.equal(loadConfigAt(path).config.env.slack?.SHARED, "a"),
  );
});

test("sandbox.env (literals) + sandbox.secretEnv (resolved) become FLY_RESIDENT_ENV_<KEY> (aws target, sprites backend)", () => {
  const aws = {
    accountId: "123456789012",
    region: "us-west-2",
    cluster: "acme",
    deployRoleArn: "arn:aws:iam::123456789012:role/deploy",
    secretsPrefix: "acme/",
    imageLabel: "release",
    networking: { cloudMapNamespace: "acme.internal" },
    services: { core: { ecrRepository: "core", ecsService: "acme-core", cpu: 512, memory: 1024 } },
  };
  withConfig(
    {
      target: "aws",
      aws,
      sandbox: {
        backend: "sprites",
        app: "acme-sandboxes",
        env: { TZ: "America/Los_Angeles" },
        secretEnv: ["COMPANY_API_TOKEN"],
      },
    },
    ({ path }) => {
      const { config } = loadConfigAt(path);
      const resolved = sandboxCoreEnv(config, (n) => (n === "COMPANY_API_TOKEN" ? "sek-ret" : undefined));
      assert.equal(resolved.env.FLY_RESIDENT_ENV_TZ, "America/Los_Angeles");
      assert.equal(resolved.env.FLY_RESIDENT_ENV_COMPANY_API_TOKEN, "sek-ret");
      assert.deepEqual(resolved.missingSecrets, []);
      const missing = sandboxCoreEnv(config);
      assert.deepEqual(missing.missingSecrets, ["COMPANY_API_TOKEN"]);
      assert.equal(missing.env.FLY_RESIDENT_ENV_COMPANY_API_TOKEN, undefined);
      assert.equal(missing.env.FLY_RESIDENT_ENV_TZ, "America/Los_Angeles");
    },
  );
});

test('target "docker" rejects sandbox.env/secretEnv on the default and sprites backends (dead Fly resident-env writes)', () => {
  const cases: unknown[] = [
    { app: "acme-sandboxes", env: { TZ: "UTC" } },
    { app: "acme-sandboxes", secretEnv: ["COMPANY_API_TOKEN"] },
    { app: "acme-sandboxes", env: { TZ: "UTC" }, secretEnv: ["COMPANY_API_TOKEN"] },
    { app: "acme-sandboxes", secretEnv: [] },
    { backend: "sprites", app: "acme-sandboxes", env: { TZ: "UTC" } },
    { backend: "sprites", app: "acme-sandboxes", secretEnv: ["COMPANY_API_TOKEN"] },
  ];
  for (const sandbox of cases) {
    withConfig({ sandbox }, ({ path }) =>
      assert.throws(
        () => loadConfigAt(path),
        /target "docker" does not support .*org service credential.*"delivery": "env"/,
        `expected ${JSON.stringify(sandbox)} rejected`,
      ),
    );
  }
});

test('target "docker" still deploys sandbox.app-only configs (default and explicit sprites backend)', () => {
  withConfig({ sandbox: { app: "acme-sandboxes" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.sandbox?.app, "acme-sandboxes");
  });
  withConfig({ sandbox: { backend: "sprites", app: "acme-sandboxes" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.sandbox?.backend, "sprites");
  });
});

test("no sandbox block → no injected env, lenient undefined app", () => {
  withConfig({}, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.sandbox, undefined);
    assert.deepEqual(sandboxCoreEnv(config), { env: {}, missingSecrets: [] });
  });
});

test("sandbox shape errors: object, app non-empty string, env string-map, secretEnv valid names", () => {
  const cases: Array<{ sandbox: unknown; rx: RegExp }> = [
    { sandbox: "x", rx: /"sandbox" must be an object/ },
    { sandbox: ["x"], rx: /"sandbox" must be an object/ },
    { sandbox: { app: "" }, rx: /"sandbox.app" must be a non-empty string/ },
    { sandbox: { app: 5 }, rx: /"sandbox.app" must be a non-empty string/ },
    { sandbox: { env: { TZ: 5 } }, rx: /"sandbox.env.TZ" must be a string/ },
    { sandbox: { env: { "1BAD": "x" } }, rx: /"sandbox.env" key .* is not a valid env var name/ },
    { sandbox: { secretEnv: "X" }, rx: /"sandbox.secretEnv" must be an array of strings/ },
    { sandbox: { secretEnv: ["1BAD"] }, rx: /not a valid env var name/ },
    {
      sandbox: { backend: "k8s", app: "acme-sandboxes" },
      rx: /"sandbox.backend" must be "local".*"sprites".*"aws".*"agent37".*"superserve".*"e2b".*or "render"/,
    },
    {
      sandbox: { backend: "fly", app: "acme-sandboxes" },
      rx: /"sandbox.backend" must be "local".*"sprites".*"aws".*"agent37".*"superserve".*"e2b".*or "render"/,
    },
    {
      sandbox: { backend: "aws", app: "acme-sandboxes" },
      rx: /"sandbox.backend": "aws" \(Lambda MicroVM sandboxes\) requires target "aws"/,
    },
  ];
  for (const { sandbox, rx } of cases) {
    withConfig({ sandbox }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), rx, `expected ${JSON.stringify(sandbox)} rejected`),
    );
  }
});

test("docker accepts an explicit local sandbox image without Fly coordinates", () => {
  withConfig({ sandbox: { backend: "local", image: "qm-sandbox-local:latest" } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.deepEqual(sandboxCoreEnv(config), {
      env: { SANDBOX_BACKEND: "local", LOCAL_SANDBOX_IMAGE: "qm-sandbox-local:latest" },
      missingSecrets: [],
    });
  });
});

test("local sandbox config is docker-only and rejects unused Fly settings", () => {
  withConfig({ target: "fly", sandbox: { backend: "local" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /"sandbox.backend": "local" requires target "docker"/);
  });
  withConfig({ sandbox: { backend: "local", app: "acme-sandboxes" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /"sandbox.backend": "local" ignores "sandbox.app"/);
  });
});

test("agent37 is a deployment backend on every target and rejects unused Fly settings", () => {
  for (const target of ["docker", "fly"] as const) {
    withConfig({ target, sandbox: { backend: "agent37" } }, ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.deepEqual(sandboxCoreEnv(config), {
        env: { SANDBOX_BACKEND: "agent37" },
        missingSecrets: [],
      });
    });
  }
  withConfig({ sandbox: { backend: "agent37", app: "unused" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /"sandbox.backend": "agent37" ignores "sandbox.app"/);
  });
});

test("e2b is a deployment backend on every target and rejects unused Fly settings", () => {
  for (const target of ["docker", "fly"] as const) {
    withConfig({ target, sandbox: { backend: "e2b" } }, ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.deepEqual(sandboxCoreEnv(config), {
        env: { SANDBOX_BACKEND: "e2b" },
        missingSecrets: [],
      });
    });
  }
  withConfig({ sandbox: { backend: "e2b", app: "unused" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /"sandbox.backend": "e2b" ignores "sandbox.app"/);
  });
});

test("superserve backend requires the agent template in env.core", () => {
  withConfig({ sandbox: { backend: "superserve" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /superserve sandbox backend requires env.core.SUPERSERVE_TEMPLATE/);
  });
  withConfig({ env: { core: { SANDBOX_BACKEND: "superserve" } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /superserve sandbox backend requires env.core.SUPERSERVE_TEMPLATE/);
  });
  withConfig({ sandbox: { backend: "superserve" }, env: { core: { SUPERSERVE_TEMPLATE: "  " } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /superserve sandbox backend requires env.core.SUPERSERVE_TEMPLATE/);
  });
  withConfig(
    { sandbox: { backend: "superserve" }, env: { core: { SUPERSERVE_TEMPLATE: "qm-agent-1.0.0" } } },
    ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.deepEqual(sandboxCoreEnv(config), { env: { SANDBOX_BACKEND: "superserve" }, missingSecrets: [] });
    },
  );
});

test("Superserve selection honors env.core.SANDBOX_BACKEND overrides", () => {
  withConfig({ sandbox: { backend: "local" }, env: { core: { SANDBOX_BACKEND: "superserve" } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /superserve sandbox backend requires env.core.SUPERSERVE_TEMPLATE/);
  });
  withConfig({ sandbox: { backend: "local" }, env: { core: { SANDBOX_BACKEND: " superserve " } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /superserve sandbox backend requires env.core.SUPERSERVE_TEMPLATE/);
  });
  withConfig({ sandbox: { backend: "superserve" }, env: { core: { SANDBOX_BACKEND: "   " } } }, ({ path }) => {
    assert.throws(
      () => loadConfigAt(path),
      /"env.core.SANDBOX_BACKEND" is blank/,
      "a blank override is refused rather than rendered over the sandbox block",
    );
  });
  withConfig(
    {
      target: "fly",
      sandbox: { backend: "sprites", app: "acme-sandboxes", secretEnv: ["COMPANY_API_TOKEN"] },
      env: { core: { SANDBOX_BACKEND: "superserve", SUPERSERVE_TEMPLATE: "qm-agent-1.0.0" } },
    },
    ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.deepEqual(
        sandboxCoreEnv(config),
        { env: { SANDBOX_BACKEND: "superserve" }, missingSecrets: [] },
        "the overridden backend's settings are not demanded or injected",
      );
    },
  );
  withConfig(
    {
      sandbox: { backend: "local" },
      env: { core: { SANDBOX_BACKEND: "superserve", SUPERSERVE_TEMPLATE: "qm-agent-1.0.0" } },
    },
    ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.equal(config.sandbox?.backend, "local");
    },
  );
  withConfig({ sandbox: { backend: "superserve" }, env: { core: { SANDBOX_BACKEND: "local" } } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(localSandboxActive(config), true, "docker prepares the local sandbox the override actually runs");
    assert.equal(sandboxCoreEnv(config).env.SANDBOX_BACKEND, "local");
  });
  withConfig(
    {
      sandbox: { backend: "local" },
      env: { core: { SANDBOX_BACKEND: "superserve", SUPERSERVE_TEMPLATE: "qm-agent-1.0.0" } },
    },
    ({ path }) => {
      assert.equal(
        localSandboxActive(loadConfigAt(path).config),
        false,
        "a remote override never mounts the host docker socket",
      );
    },
  );
  for (const override of ["agent37", "sprites", "", "   "]) {
    withConfig({ sandbox: { backend: "local" }, env: { core: { SANDBOX_BACKEND: override } } }, ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.equal(localSandboxActive(config), true);
      assert.equal(sandboxCoreEnv(config).env.SANDBOX_BACKEND, "local");
    });
  }
  withConfig({ sandbox: { backend: "agent37" }, env: { core: { SANDBOX_BACKEND: "sprites" } } }, ({ path }) =>
    assert.equal(sandboxCoreEnv(loadConfigAt(path).config).env.SANDBOX_BACKEND, "agent37"),
  );
});

test("sandbox.backend alone makes the backend's credential a required secret on every target", () => {
  for (const target of ["docker", "fly"] as const) {
    withConfig(
      { target, sandbox: { backend: "superserve" }, env: { core: { SUPERSERVE_TEMPLATE: "qm-agent-1.0.0" } } },
      ({ path }) => {
        const secret = computedSecrets(loadConfigAt(path).config).find((s) => s.name === "SUPERSERVE_API_KEY");
        assert.ok(secret?.required, `${target} requires the key without duplicating SANDBOX_BACKEND under env.core`);
      },
    );
  }
});

test("loadConfigInDir reads qm.config.jsonc from the deployment dir (no walk-up)", () => {
  withConfig({}, ({ dir }) => {
    assert.equal(loadConfigInDir(dir).config.orgId, "acme");
  });
  const empty = mkdtempSync(join(tmpdir(), "qm-empty-"));
  try {
    assert.throws(() => loadConfigInDir(empty), /no qm.config.jsonc/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("config JSONC accepts comments and trailing commas like tsconfig.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-jsonc-"));
  const path = join(dir, CONFIG_FILENAME);
  try {
    writeFileSync(
      path,
      `{
      // JSONC comment
      "contract": 1,
      "orgId": "acme",
      "publicUrl": "http://localhost:8080",
      "target": "docker",
      "services": ["core",],
    }`,
    );
    assert.deepEqual(loadConfigAt(path).config.services, ["core"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("updateConfigStrings preserves JSONC while recording immutable service pins", () => {
  const digest = `registry.fly.io/acme-core@sha256:${"a".repeat(64)}`;
  const updated = updateConfigStrings(
    `{
  // deployment
  "contract": 1,
  "imageOverrides": {}
}
`,
    ["imageOverrides"],
    { core: digest },
  );
  assert.match(updated, /\/\/ deployment/);
  assert.equal(
    (JSON.parse(updated.replace(/^\s*\/\/.*$/gm, "")) as { imageOverrides: { core: string } }).imageOverrides.core,
    digest,
  );
});

test("updateConfigStrings creates missing nested objects and updates existing keys", () => {
  const updated = updateConfigStrings(`{ "orgId": "acme", "env": { "core": { "A": "1" } } }`, ["env", "core"], {
    A: "2",
    B: "3",
  });
  assert.deepEqual(JSON.parse(updated).env.core, { A: "2", B: "3" });
  const created = updateConfigStrings(`{ "orgId": "acme" }`, ["env", "core"], { B: "3" });
  assert.deepEqual(JSON.parse(created), { orgId: "acme", env: { core: { B: "3" } } });
});

test("readConfigOrgId reports a malformed config instead of falling back", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-org-"));
  try {
    const path = join(dir, "qm.config.jsonc");
    writeFileSync(path, `{ "orgId": "acme", }`);
    assert.equal(readConfigOrgId(path), "acme");
    writeFileSync(path, `{ "orgId": `);
    assert.throws(() => readConfigOrgId(path), /is not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secretEnv (per-service) validates service keys, env-var names, and managed ports", () => {
  withConfig(
    { secretEnv: { core: { OPENAI_API_KEY: "OPENAI_API_KEY", DEPLOY_APPS_SESSION_SECRET: "PORTAL_SESSION_SECRET" } } },
    ({ path }) => {
      assert.deepEqual(loadConfigAt(path).config.secretEnv, {
        core: { OPENAI_API_KEY: "OPENAI_API_KEY", DEPLOY_APPS_SESSION_SECRET: "PORTAL_SESSION_SECRET" },
      });
    },
  );
  withConfig({ secretEnv: {} }, ({ path }) => assert.equal(loadConfigAt(path).config.secretEnv, undefined));
  withConfig({ secretEnv: { nope: { A: "A" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /"secretEnv" has unknown service "nope"/),
  );
  withConfig({ secretEnv: { core: { "not a name": "A" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /not a valid env var name/),
  );
  withConfig({ secretEnv: { core: { A: "not a name" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /must name a secret-store entry/),
  );
  withConfig({ secretEnv: { core: { A: 1 } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /"secretEnv.core.A" must be a string/),
  );
  withConfig({ secretEnv: { core: { PORT: "SOME_SECRET" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /"secretEnv.core.PORT" is managed by the deployment target/),
  );
});

test("securityScreen declares one external proxy and requires secret-store routing", () => {
  const securityScreen = {
    mode: "observe",
    classifier: "proxy",
    provider: "example-screen",
    endpoint: "https://screen.example.test/classify",
  };
  withConfig(
    { securityScreen, secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" } } },
    ({ path }) => assert.deepEqual(loadConfigAt(path).config.securityScreen, securityScreen),
  );
  withConfig({ securityScreen }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /classifier proxy requires secretEnv\.core\.SECURITY_SCREEN_PROXY_TOKEN/),
  );
  withConfig({ secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /SECURITY_SCREEN_PROXY_TOKEN requires securityScreen/),
  );
  for (const invalid of [
    { ...securityScreen, classifier: "sdk" },
    { ...securityScreen, mode: "shadow" },
    { ...securityScreen, backend: "proxy" },
    { ...securityScreen, provider: "Bad Provider" },
    { ...securityScreen, provider: "surface" },
    { ...securityScreen, provider: "origin" },
    { ...securityScreen, endpoint: "http://screen.example.test/classify" },
    { ...securityScreen, extra: true },
  ]) {
    withConfig(
      { securityScreen: invalid, secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" } } },
      ({ path }) => assert.throws(() => loadConfigAt(path), /securityScreen/),
    );
  }
});

test("securityScreen owns its derived environment and keeps its token on core", () => {
  const securityScreen = {
    mode: "enforce",
    classifier: "proxy",
    provider: "example-screen",
    endpoint: "https://screen.example.test/classify",
  };
  withConfig(
    {
      securityScreen,
      secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" } },
      env: { core: { SECURITY_SCREEN_PROXY_ENDPOINT: "https://other.example.test/classify" } },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /managed by securityScreen/),
  );
  withConfig(
    {
      securityScreen,
      secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" } },
      env: { core: { SECURITY_SCREEN_PROXY_TOKEN: "plaintext-token" } },
    },
    ({ path }) =>
      assert.throws(() => loadConfigAt(path), /env\.core\.SECURITY_SCREEN_PROXY_TOKEN.*managed by securityScreen/),
  );
  withConfig(
    {
      securityScreen,
      secretEnv: {
        core: {
          SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN",
          SECURITY_SCREEN_PROXY_ENDPOINT: "EXAMPLE_SCREEN_ENDPOINT",
        },
      },
    },
    ({ path }) =>
      assert.throws(
        () => loadConfigAt(path),
        /secretEnv\.core\.SECURITY_SCREEN_PROXY_ENDPOINT.*managed by securityScreen/,
      ),
  );
  withConfig(
    {
      services: ["core", "slack"],
      securityScreen,
      secretEnv: {
        core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" },
        slack: { SECURITY_SCREEN_CLASSIFIER: "EXAMPLE_SCREEN_CLASSIFIER" },
      },
    },
    ({ path }) =>
      assert.throws(
        () => loadConfigAt(path),
        /secretEnv\.slack\.SECURITY_SCREEN_CLASSIFIER.*managed by securityScreen/,
      ),
  );
  withConfig(
    {
      services: ["core", "slack"],
      securityScreen,
      secretEnv: {
        core: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" },
        slack: { SECURITY_SCREEN_PROXY_TOKEN: "EXAMPLE_SCREEN_TOKEN" },
      },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /SECURITY_SCREEN_PROXY_TOKEN may be routed only to core/),
  );
});

test("env.core.MODEL_PROVIDER is validated as the provider core will actually use", () => {
  withConfig({ modelProvider: "openai", env: { core: { MODEL_PROVIDER: "anthropic" } } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.modelProvider, "openai", "the override decides, the declaration stays");
  });
  withConfig({ env: { core: { MODEL_PROVIDER: "bedrock" } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /env.core.MODEL_PROVIDER must be one of/);
  });
});

test("screening defaults off and the model classifier needs no proxy settings", () => {
  assert.deepEqual(securityScreenEnv({}), { SECURITY_SCREEN: "off" });
  for (const mode of ["off", "observe", "enforce"] as const) {
    withConfig({ securityScreen: { mode } }, ({ path }) => {
      const { config } = loadConfigAt(path);
      assert.deepEqual(securityScreenEnv(config), { SECURITY_SCREEN: mode });
    });
    withConfig({ securityScreen: { mode, provider: "example-screen" } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /require classifier proxy/),
    );
    withConfig(
      { securityScreen: { mode }, secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "TOKEN" } } },
      ({ path }) => assert.throws(() => loadConfigAt(path), /requires securityScreen classifier proxy/),
    );
  }
  withConfig({ securityScreen: { backend: "off" } }, ({ path }) =>
    assert.deepEqual(securityScreenEnv(loadConfigAt(path).config), { SECURITY_SCREEN: "off" }),
  );
  for (const retired of [
    { backend: "model" },
    { mode: "enforce", allPostures: true },
    { mode: "observe", rollout: "shadow" },
  ]) {
    withConfig({ securityScreen: retired }, ({ path }) => assert.throws(() => loadConfigAt(path), /retired/));
  }
});

test("proxy deployment rendering names the mode and classifier", () => {
  withConfig(
    {
      securityScreen: {
        mode: "enforce",
        classifier: "proxy",
        provider: "fixture",
        endpoint: "https://screen.example.test/classify",
      },
      secretEnv: { core: { SECURITY_SCREEN_PROXY_TOKEN: "SCREEN_TOKEN" } },
    },
    ({ path }) => {
      assert.deepEqual(securityScreenEnv(loadConfigAt(path).config), {
        SECURITY_SCREEN: "enforce",
        SECURITY_SCREEN_CLASSIFIER: "proxy",
        SECURITY_SCREEN_PROXY_PROVIDER: "fixture",
        SECURITY_SCREEN_PROXY_ENDPOINT: "https://screen.example.test/classify",
      });
    },
  );
});
