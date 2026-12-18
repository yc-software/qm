import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  doctorCommon,
  localDoctorSecrets,
  requiredSlackScopes,
  slackManifestBotScopes,
} from "../src/backends/doctor.ts";
import { flyDoctor, verifyLocalFlyTokens } from "../src/backends/fly.ts";
import { dockerDoctor } from "../src/backends/docker.ts";
import { validatePortalTrust, type QmConfig } from "../src/config.ts";
import { captureConsole, captureOutputAsync } from "./console-capture.ts";
import { fakeFly } from "./fly-fixture.ts";

const config: QmConfig = {
  contract: 1,
  orgId: "acme",
  publicUrl: "http://localhost:8082",
  target: "docker",
  services: ["core"],
  plugins: [],
  skills: [],
  env: {},
  imageOverrides: {},
  sandbox: { app: "acme-sandboxes" },
};

const SIGN_IN = { OIDC_CLIENT_ID: "real-client-id", OIDC_ALLOWED_EMAIL_DOMAIN: "example.com" };

test("Docker doctor rejects missing and placeholder required secrets before external probes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-doctor-required-"));
  writeFileSync(join(dir, ".env"), "CORE_SIGNING_SECRET=replace-me\n");
  const prior = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "";
  try {
    await assert.rejects(
      dockerDoctor(config, dir),
      /CAPABILITY_SECRET, CONNECTOR_SECRET_KEY, CORE_SIGNING_SECRET, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, PORTAL_EXPECTED_TEAM_ID, PORTAL_IDENTITY_SECRET, PORTAL_SESSION_SECRET, PUBLIC_API_URL, SKILL_SIGNING_SECRET/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prior;
  }
});

test("doctor allows deferred Slack setup but rejects a partial token pair", async () => {
  const { sandbox: _sandbox, ...withoutSandbox } = config;
  void _sandbox;
  const deferredConfig: QmConfig = {
    ...withoutSandbox,
    services: ["core", "slack"],
    env: { core: SIGN_IN },
  };
  const required = new Map([
    ["PUBLIC_API_URL", "https://acme.example.com"],
    ["CAPABILITY_SECRET", "a".repeat(64)],
    ["CONNECTOR_SECRET_KEY", "b".repeat(64)],
    ["CORE_SIGNING_SECRET", "c".repeat(64)],
    ["PORTAL_IDENTITY_SECRET", "d".repeat(64)],
    ["SKILL_SIGNING_SECRET", "e".repeat(64)],
  ]);
  await assert.doesNotReject(doctorCommon(deferredConfig, required));
  await assert.rejects(
    doctorCommon(deferredConfig, new Map([...required, ["SLACK_BOT_TOKEN", "xoxb-only"]])),
    /both SLACK_BOT_TOKEN and SLACK_APP_TOKEN/,
  );
});

test("doctor rejects missing and placeholder sign-in OIDC client ids and tenant gates", async () => {
  const { sandbox: _sandbox, ...withoutSandbox } = config;
  void _sandbox;
  const signInConfig: QmConfig = {
    ...withoutSandbox,
    services: ["core"],
    env: { core: { OIDC_CLIENT_ID: "replace-me" } },
  };
  for (const oidcClientId of ["", "   ", "replace-me", " replace-me "]) {
    await assert.rejects(
      doctorCommon({ ...signInConfig, env: { core: { OIDC_CLIENT_ID: oidcClientId } } }, new Map()),
      /OIDC_CLIENT_ID may not be a placeholder/,
    );
  }
  const rejectedGates: Array<Record<string, string>> = [
    { PORTAL_EXPECTED_TEAM_ID: " " },
    { PORTAL_EXPECTED_TEAM_ID: "replace-me", OIDC_ALLOWED_EMAIL_DOMAIN: "todo" },
  ];
  for (const gate of rejectedGates) {
    await assert.rejects(
      doctorCommon({ ...signInConfig, env: { core: { OIDC_CLIENT_ID: "real-client-id", ...gate } } }, new Map()),
      /must be a valid, non-placeholder email domain|may not be a placeholder/,
    );
  }
  const acceptedGates: Array<Record<string, string>> = [
    { OIDC_ALLOWED_EMAIL_DOMAIN: "example.com" },
    { PORTAL_EXPECTED_TEAM_ID: "T123" },
    { OIDC_ALLOWED_EMAIL_DOMAIN: "example.com", PORTAL_EXPECTED_TEAM_ID: "T123" },
  ];
  for (const gate of acceptedGates) {
    await assert.doesNotReject(
      doctorCommon({ ...signInConfig, env: { core: { OIDC_CLIENT_ID: "real-client-id", ...gate } } }, new Map()),
    );
  }
  assert.doesNotThrow(() =>
    validatePortalTrust(
      { ...signInConfig, env: { core: {} } },
      "config",
      new Map([
        ["OIDC_CLIENT_ID", "secret-client"],
        ["PORTAL_EXPECTED_TEAM_ID", "T123"],
      ]),
    ),
  );
  assert.throws(
    () => validatePortalTrust({ ...signInConfig, env: { core: {} } }, "config", new Map()),
    /OIDC_CLIENT_ID in env\.core or the target secret store/,
  );
});

test("remote doctor keeps missing local email values distinct from disabled email", async (t) => {
  const brokerConfig: QmConfig = {
    ...config,
    sandbox: undefined,
    services: ["core", "auth"],
    env: {
      core: {},
      auth: { AUTH_EMAIL_TRANSPORT: "resend", AUTH_ALLOWED_EMAIL_DOMAIN: "example.com" },
    },
  };
  setEnv(t, "RESEND_API_KEY", "");
  setEnv(t, "AUTH_EMAIL_FROM", "");
  for (const secrets of [new Map<string, string>(), new Map([["AUTH_EMAIL_FROM", "noreply@example.com"]])]) {
    const output = (
      await captureOutputAsync(() => doctorCommon(brokerConfig, secrets, { allowMissingValues: true }))
    ).join("\n");
    assert.match(output, /RESEND_API_KEY is not available locally/);
    assert.doesNotMatch(output, /sign-in email: disabled/);
  }
});

test("doctor requires sign-in identity and email sender values by default", async () => {
  await assert.rejects(
    doctorCommon(
      {
        ...config,
        services: ["core"],
        env: { core: { OIDC_ALLOWED_EMAIL_DOMAIN: "example.com" } },
      },
      new Map(),
    ),
    /requires a non-placeholder OIDC_CLIENT_ID/,
  );
  await assert.rejects(
    doctorCommon(
      {
        ...config,
        services: ["core", "auth"],
        env: {
          auth: {
            AUTH_EMAIL_TRANSPORT: "resend",
            AUTH_EMAIL_FROM: "invalid",
            AUTH_ALLOWED_EMAIL_DOMAIN: "example.com",
          },
        },
      },
      new Map([
        ["RESEND_API_KEY", "re_test"],
        ["AUTH_EMAIL_FROM", "invalid"],
      ]),
    ),
    /AUTH_EMAIL_FROM must be a verified sender address/,
  );
});

const FLY: QmConfig = { ...config, target: "fly", appPrefix: "acme", region: "sjc", flyOrg: "personal" };
const CORE_SECRETS =
  "CAPABILITY_SECRET\nCONNECTOR_SECRET_KEY\nCORE_SIGNING_SECRET\nPORTAL_IDENTITY_SECRET\nSKILL_SIGNING_SECRET\nFLY_API_TOKEN\n";

function setEnv(t: TestContext, name: string, value: string | undefined): void {
  const prior = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qm-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function flyDir(t: TestContext, secretsByApp: Record<string, string>): string {
  const dir = tempDir(t);
  const fly = fakeFly(
    dir,
    `const args = process.argv.slice(2);\nprocess.stdout.write(${JSON.stringify(secretsByApp)}[args[args.indexOf("-a") + 1]] ?? "");`,
  );
  t.after(fly.restore);
  return dir;
}

function consoleLines(t: TestContext): string[] {
  const { lines, restore } = captureConsole();
  t.after(restore);
  return lines;
}

test("Fly doctor requires the signing secret for source plugins absent from config", async (t) => {
  const dir = flyDir(t, { "acme-core": `${CORE_SECRETS}FLY_DEPLOY_API_TOKEN\n` });
  mkdirSync(join(dir, "plugins", "linear"), { recursive: true });
  writeFileSync(join(dir, "plugins", "linear", "Dockerfile"), "FROM scratch\n");
  await assert.rejects(flyDoctor(FLY, dir), /acme-linear: missing CORE_SIGNING_SECRET/);
});

test("Fly doctor rejects persisted core access on coreless plugins", async (t) => {
  const dir = flyDir(t, { "acme-core": CORE_SECRETS, "acme-signer": "CORE_API_URL\nCORE_SIGNING_SECRET\n" });
  await assert.rejects(
    flyDoctor({ ...FLY, plugins: [{ name: "signer", image: "ghcr.io/acme/signer:1", coreAccess: false }] }, dir),
    /unexpected CORE_API_URL[\s\S]*unexpected CORE_SIGNING_SECRET/,
  );
});

test("Fly doctor demands the plain name too for a dual-role (core + sandbox) secret", async (t) => {
  const dir = flyDir(t, {
    "acme-core": `${CORE_SECRETS}FLY_DEPLOY_API_TOKEN\nFLY_RESIDENT_ENV_ANTHROPIC_API_KEY\n`,
  });
  await assert.rejects(
    flyDoctor({ ...FLY, sandbox: { app: "acme-sandboxes", secretEnv: ["ANTHROPIC_API_KEY"] } }, dir),
    /acme-core: missing ANTHROPIC_API_KEY/,
  );
});

test("Fly doctor reports apps that are not created yet as pending, not missing secrets", async (t) => {
  const dir = tempDir(t);
  const fly = fakeFly(
    dir,
    `if (a.startsWith("secrets list")) {\n  process.stderr.write("Error: app not found");\n  process.exit(1);\n}`,
  );
  t.after(fly.restore);
  const lines = consoleLines(t);
  await assert.doesNotReject(flyDoctor(FLY, dir));
  assert.ok(
    lines.some((line) => line.includes("acme-core: not created yet")),
    `printed: ${lines.join(" | ")}`,
  );
  assert.ok(!lines.some((line) => line.includes("missing")), `printed: ${lines.join(" | ")}`);
});

test("doctor reads the deployment's slack-app-manifest.yml scopes, falling back to the template", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-doctor-manifest-"));
  try {
    const templateScopes = requiredSlackScopes();
    assert.ok(templateScopes.includes("chat:write"), "template scopes parse");
    assert.deepEqual(requiredSlackScopes(dir), templateScopes, "no deployment manifest → template");
    writeFileSync(
      join(dir, "slack-app-manifest.yml"),
      [
        "display_information:",
        "  name: acme Agent",
        "oauth_config:",
        "  scopes:",
        "    bot:",
        "      - chat:write",
        "      - custom:scope",
        "settings:",
        "  socket_mode_enabled: true",
      ].join("\n"),
    );
    assert.deepEqual(requiredSlackScopes(dir), ["chat:write", "custom:scope"], "deployment manifest wins");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requiredSlackScopes warns when the deployment manifest lags the template's scopes, and stays quiet on a superset", (t) => {
  const dir = tempDir(t);
  const lines = consoleLines(t);
  const templateScopes = requiredSlackScopes();
  writeFileSync(join(dir, "slack-app-manifest.yml"), "oauth_config:\n  scopes:\n    bot:\n      - chat:write\n");
  requiredSlackScopes(dir);
  assert.equal(lines.length, 1, "a lagging manifest draws exactly one warning");
  for (const scope of templateScopes.filter((s) => s !== "chat:write")) {
    assert.ok(lines[0]!.includes(scope), `warning names missing scope ${scope}`);
  }
  lines.length = 0;
  writeFileSync(
    join(dir, "slack-app-manifest.yml"),
    JSON.stringify({ oauth_config: { scopes: { bot: [...templateScopes, "custom:extra"] } } }),
  );
  assert.deepEqual(requiredSlackScopes(dir), [...templateScopes, "custom:extra"]);
  assert.deepEqual(lines, [], "a superset manifest draws no warning");
});

test("slackManifestBotScopes reads JSON and YAML manifests, block or flow lists, with comments", () => {
  assert.deepEqual(slackManifestBotScopes('{"oauth_config":{"scopes":{"bot":["a:b","c:d"]}}}'), ["a:b", "c:d"]);
  assert.deepEqual(slackManifestBotScopes("oauth_config:\n  scopes:\n    bot: [a:b, \"c:d\", 'e:f']  # sync\n"), [
    "a:b",
    "c:d",
    "e:f",
  ]);
  const yaml = [
    "oauth_config:",
    "  scopes:",
    "    bot:",
    "      - chat:write",
    "      # socket mode needs this",
    "      - users:read  # directory sync",
    '      - "channels:history"',
    "settings:",
    "  socket_mode_enabled: true",
  ].join("\n");
  assert.deepEqual(slackManifestBotScopes(yaml), ["chat:write", "users:read", "channels:history"]);
});

test("requiredSlackScopes throws when a manifest exists but zero scopes parse", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-doctor-zeroscope-"));
  try {
    writeFileSync(join(dir, "slack-app-manifest.yml"), "display_information:\n  name: acme Agent\n");
    assert.throws(() => requiredSlackScopes(dir), /no bot scopes parse/);
    writeFileSync(join(dir, "slack-app-manifest.yml"), "oauth_config: [unclosed\n");
    assert.throws(() => requiredSlackScopes(dir), /slack-app-manifest\.yml is not a valid Slack manifest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SLACK_TOKENS = new Map([
  ["SLACK_BOT_TOKEN", "xoxb-test"],
  ["SLACK_APP_TOKEN", "xapp-test"],
]);

function slackConfig(): QmConfig {
  const { sandbox: _sandbox, ...rest } = config;
  void _sandbox;
  return { ...rest, services: ["core", "slack"], env: { core: SIGN_IN } };
}

function manifestDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qm-doctor-fetch-"));
  writeFileSync(
    join(dir, "slack-app-manifest.yml"),
    "oauth_config:\n  scopes:\n    bot:\n      - chat:write\n      - users:read\n",
  );
  return dir;
}

async function withStubbedSlack<T>(responses: { auth: Response; socket?: Response }, fn: () => Promise<T>): Promise<T> {
  const priorFetch = globalThis.fetch;
  const priorBot = process.env.SLACK_BOT_TOKEN;
  const priorApp = process.env.SLACK_APP_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.SLACK_APP_TOKEN;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://slack.com/api/auth.test") return responses.auth;
    if (url === "https://slack.com/api/apps.connections.open") {
      return responses.socket ?? new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = priorFetch;
    if (priorBot !== undefined) process.env.SLACK_BOT_TOKEN = priorBot;
    if (priorApp !== undefined) process.env.SLACK_APP_TOKEN = priorApp;
  }
}

const authOk = (scopes?: string): Response =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes },
  });

test("slackCheck passes when granted scopes are a superset of the manifest's", async () => {
  const dir = manifestDir();
  try {
    await withStubbedSlack({ auth: authOk("chat:write, users:read, extra:scope") }, () =>
      doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Slack doctor validates deployment-file tokens before conflicting ambient tokens", async () => {
  const dir = manifestDir();
  const priorFetch = globalThis.fetch;
  const priorBot = process.env.SLACK_BOT_TOKEN;
  const priorApp = process.env.SLACK_APP_TOKEN;
  process.env.SLACK_BOT_TOKEN = "xoxb-ambient";
  process.env.SLACK_APP_TOKEN = "xapp-ambient";
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("authorization") ?? "");
    const url = String(input);
    return url.endsWith("/auth.test")
      ? authOk("chat:write, users:read")
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    await doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir });
    assert.deepEqual(seen, ["Bearer xoxb-test", "Bearer xapp-test"]);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorBot === undefined) delete process.env.SLACK_BOT_TOKEN;
    else process.env.SLACK_BOT_TOKEN = priorBot;
    if (priorApp === undefined) delete process.env.SLACK_APP_TOKEN;
    else process.env.SLACK_APP_TOKEN = priorApp;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Slack doctor validates the bot through its configured API while Socket Mode stays on Slack", async () => {
  const dir = manifestDir();
  const priorFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    return url.endsWith("/auth.test")
      ? authOk("chat:write, users:read")
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    await doctorCommon(
      slackConfig(),
      new Map([...SLACK_TOKENS, ["SLACK_API_URL", "https://slack-twin.example/api/"]]),
      { configDir: dir },
    );
    assert.deepEqual(seen, ["https://slack-twin.example/api/auth.test", "https://slack.com/api/apps.connections.open"]);
  } finally {
    globalThis.fetch = priorFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Slack doctor does not require a Socket Mode token for HTTP events", async () => {
  const dir = manifestDir();
  const httpConfig = { ...slackConfig(), env: { core: SIGN_IN, slack: { SLACK_EVENTS_MODE: "http" } } };
  try {
    await withStubbedSlack({ auth: authOk("chat:write, users:read") }, () =>
      doctorCommon(httpConfig, new Map([["SLACK_BOT_TOKEN", "xoxb-test"]]), { configDir: dir }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slackCheck fails naming each manifest scope the token lacks", async () => {
  const dir = manifestDir();
  try {
    await withStubbedSlack({ auth: authOk("chat:write") }, () =>
      assert.rejects(doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir }), /missing scopes: users:read/),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slackCheck surfaces a rejected bot token with Slack's error code", async () => {
  const dir = manifestDir();
  try {
    await withStubbedSlack(
      { auth: new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 }) },
      () =>
        assert.rejects(
          doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir }),
          /bot token rejected \(invalid_auth\)/,
        ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slackCheck treats a missing x-oauth-scopes header as zero granted scopes, not a pass", async () => {
  const dir = manifestDir();
  try {
    await withStubbedSlack({ auth: authOk() }, () =>
      assert.rejects(
        doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir }),
        /missing scopes: chat:write, users:read/,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slackCheck rejects a bad Socket Mode app token even when the bot token passes", async () => {
  const dir = manifestDir();
  try {
    await withStubbedSlack(
      {
        auth: authOk("chat:write, users:read"),
        socket: new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 }),
      },
      () =>
        assert.rejects(
          doctorCommon(slackConfig(), SLACK_TOKENS, { configDir: dir }),
          /app token rejected \(invalid_auth\)/,
        ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor treats a missing sandbox block as info (no Fly checks), not a failure", async (t) => {
  const { sandbox: _sandbox, ...rest } = config;
  void _sandbox;
  const noSandbox: QmConfig = { ...rest, env: { core: SIGN_IN } };
  setEnv(t, "FLY_BIN", "/nonexistent/fly-should-never-run");
  const lines = consoleLines(t);
  await doctorCommon(
    noSandbox,
    new Map([
      ["PUBLIC_API_URL", "https://acme.example.com"],
      ["CAPABILITY_SECRET", "capability-value"],
      ["CONNECTOR_SECRET_KEY", "connector-value".repeat(3)],
      ["CORE_SIGNING_SECRET", "source-value".repeat(4)],
      ["PORTAL_IDENTITY_SECRET", "identity-value"],
      ["SKILL_SIGNING_SECRET", "skill-value".repeat(4)],
    ]),
  );
  assert.ok(
    lines.some((line) => line.includes("sandbox: not configured")),
    `printed: ${lines.join(" | ")}`,
  );
});

test("an explicitly named --env-file that does not exist is a bad-path error, not 'secrets missing'", (t) => {
  const dir = tempDir(t);
  assert.throws(() => localDoctorSecrets(dir, join(dir, "nope.env")), /--env-file not found/);
  assert.deepEqual(localDoctorSecrets(dir), new Map(), "a missing default ./.env is still fine");
});

test("fly doctor reports a missing flyctl before trying `fly secrets list`", async (t) => {
  setEnv(t, "FLY_BIN", "/nonexistent/flyctl");
  await assert.rejects(flyDoctor(FLY, tempDir(t)), /flyctl not found/);
});

test("Fly doctor token probes reject expired scoped tokens without exposing them", (t) => {
  const fly = fakeFly(
    tempDir(t),
    `if (process.env.FLY_API_TOKEN === "FlyV1-good") process.exit(0);\nprocess.stderr.write("unauthorized FlyV1-expired");\nprocess.exit(1);`,
  );
  t.after(fly.restore);
  const expired = new Map([["FLY_DEPLOY_API_TOKEN", "FlyV1-expired"]]);
  assert.doesNotThrow(() => verifyLocalFlyTokens(FLY, expired));
  assert.throws(
    () =>
      verifyLocalFlyTokens({ ...FLY, env: { ...FLY.env, core: { ...FLY.env.core, DEPLOY_PROVIDER: "fly" } } }, expired),
    (error: unknown) => {
      assert.match((error as Error).message, /FLY_DEPLOY_API_TOKEN was rejected/);
      assert.doesNotMatch((error as Error).message, /FlyV1-expired/);
      return true;
    },
  );
});

test("doctor without required local values warns-and-skips the live Slack check (fly path)", async (t) => {
  const dir = tempDir(t);
  const fly = fakeFly(dir, "process.exit(0);");
  t.after(fly.restore);
  setEnv(t, "SLACK_BOT_TOKEN", undefined);
  setEnv(t, "SLACK_APP_TOKEN", undefined);
  const warned = consoleLines(t);
  await doctorCommon({ ...config, services: ["core", "slack"] }, new Map(), {
    configDir: dir,
    allowMissingValues: true,
  });
  assert.ok(
    warned.some((line) => line.includes("skipping the live Slack check")),
    `warned: ${warned.join(" | ")}`,
  );
  await assert.rejects(dockerDoctor({ ...config, services: ["core", "slack"] }, dir), /required secrets are missing/);
});

test("doctor accepts a sending-only Resend key and still rejects an invalid one", async () => {
  const brokerConfig: QmConfig = {
    ...config,
    sandbox: undefined,
    services: ["core", "portal", "auth"],
    env: {
      core: { HARNESS: "mock" },
      auth: { AUTH_EMAIL_TRANSPORT: "resend", AUTH_ALLOWED_EMAIL_DOMAIN: "example.com" },
    },
  };
  const priorFetch = globalThis.fetch;
  const log = console.log;
  console.log = (): void => undefined;
  const respond = (body: object): void => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input) === "https://api.resend.com/domains")
        return new Response(JSON.stringify(body), { status: 401 });
      throw new Error(`unexpected fetch ${String(input)}`);
    }) as typeof fetch;
  };
  const secrets = new Map([
    ["RESEND_API_KEY", "re_test"],
    ["AUTH_EMAIL_FROM", "noreply@example.com"],
  ]);
  try {
    respond({ statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" });
    await assert.doesNotReject(doctorCommon(brokerConfig, secrets));
    respond({ statusCode: 401, name: "validation_error", message: "API key is invalid" });
    await assert.rejects(doctorCommon(brokerConfig, secrets), /Resend rejected RESEND_API_KEY/);
  } finally {
    globalThis.fetch = priorFetch;
    console.log = log;
  }
});
