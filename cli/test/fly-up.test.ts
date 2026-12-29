import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QmConfig } from "../src/config.ts";
import { flyUp, mpgClusterId, mpgDirectUrl } from "../src/backends/fly.ts";
import { fakeFly, tempDir } from "./fly-fixture.ts";

test("mpgClusterId matches a whole field regardless of column position or spacing", () => {
  const header = "ID              NAME          REGION  STATUS";
  assert.equal(
    mpgClusterId(`${header}\npg-abc123       acme-pg       sjc     ready`, "acme-pg"),
    "pg-abc123",
    "name padded with spaces on both sides",
  );
  assert.equal(
    mpgClusterId(`ID       REGION  NAME\npg-abc123  sjc   acme-pg`, "acme-pg"),
    "pg-abc123",
    "name in the last column (no trailing space)",
  );
  assert.equal(mpgClusterId(`${header}\npg-abc123 acme-pg-2 sjc ready`, "acme-pg"), undefined, "no substring matches");
  assert.equal(mpgClusterId("", "acme-pg"), undefined);
});

test("mpgDirectUrl selects the direct Managed Postgres endpoint without exposing credentials", () => {
  assert.equal(
    mpgDirectUrl(
      JSON.stringify({
        credentials: {
          pgbouncer_uri: "postgresql://fly-user:p%40ss@pgbouncer.pg-123.flympg.net/fly-db",
        },
      }),
      "pg-123",
    ),
    "postgresql://fly-user:p%40ss@direct.pg-123.flympg.net/fly-db",
  );
  assert.equal(
    mpgDirectUrl(
      JSON.stringify({
        credentials: {
          direct_uri: "postgresql://fly-user:p%40ss@direct.pg-123.flympg.net/fly-db",
        },
      }),
      "pg-123",
    ),
    "postgresql://fly-user:p%40ss@direct.pg-123.flympg.net/fly-db",
  );
  assert.throws(() => mpgDirectUrl("{", "pg-123"), /invalid JSON/);
  assert.throws(
    () =>
      mpgDirectUrl(
        JSON.stringify({ credentials: { pgbouncer_uri: "postgresql://direct.pg-456.flympg.net/db" } }),
        "pg-123",
      ),
    /unrecognized database hostname/,
  );
  assert.throws(
    () =>
      mpgDirectUrl(JSON.stringify({ credentials: { direct_uri: "https://direct.pg-123.flympg.net/db" } }), "pg-123"),
    /invalid database connection scheme/,
  );
});

test("fly up provisions private object storage before enforcing provider secrets", async (t) => {
  const dir = tempDir(t);
  const state = join(dir, "storage-created");
  const marker = "QM_OWNER_CD83933C6C53374D";
  const fake = fakeFly(
    dir,
    `if (a.startsWith("apps create")) console.log("already been taken");
else if (a.startsWith("apps list")) console.log(JSON.stringify([{ Name: "acme-core" }]));
else if (a.startsWith("secrets list")) {
  console.log(${JSON.stringify(
    [
      marker,
      "CAPABILITY_SECRET",
      "CONNECTOR_SECRET_KEY",
      "CORE_SIGNING_SECRET",
      "FLY_DEPLOY_API_TOKEN",
      "FLY_API_TOKEN",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "PORTAL_EXPECTED_TEAM_ID",
      "PORTAL_IDENTITY_SECRET",
      "PORTAL_SESSION_SECRET",
      "PUBLIC_API_URL",
      "SECURITY_SCREEN_PROXY_TOKEN",
      "SKILL_SIGNING_SECRET",
    ]
      .map((name) => `${name} digest`)
      .join("\n"),
  )});
  if (fs.existsSync(${JSON.stringify(state)})) console.log("AWS_ACCESS_KEY_ID digest\\nAWS_ENDPOINT_URL_S3 digest\\nAWS_SECRET_ACCESS_KEY digest");
} else if (a.startsWith("ips list")) console.log(JSON.stringify([{ Type: "v6" }, { Type: "shared_v4" }]));
else if (a.startsWith("storage create")) fs.writeFileSync(${JSON.stringify(state)}, "1");
else if (a.startsWith("status")) console.log(JSON.stringify({ Machines: [{ config: { image: "registry.fly.io/acme-core:deployment-123" } }] }));
else if (a.startsWith("image show")) console.log(JSON.stringify([{ Registry: "registry.fly.io", Repository: "acme-core", Tag: "deployment-123", Digest: "sha256:${"b".repeat(64)}" }]));
else if (a.startsWith("mpg list")) console.log("pg-1 acme-pg");
else if (a.startsWith("mpg status")) console.log(JSON.stringify({ credentials: { direct_uri: "postgresql://u:p@direct.pg-1.flympg.net/db" } }));
else console.log("ok");`,
  );
  t.after(fake.restore);
  const config: QmConfig = {
    contract: 1,
    orgId: "acme",
    publicUrl: "https://acme.fly.dev",
    target: "fly",
    appPrefix: "acme",
    region: "sjc",
    flyOrg: "personal",
    services: ["core"],
    plugins: [],
    skills: [],
    env: {
      core: { SNAPSHOT_STORE: "s3", TRANSFER_STORE: "s3", S3_BUCKET: "acme-data", S3_REGION: "auto" },
    },
    imageOverrides: {},
    sandbox: { app: "acme-sandboxes" },
  };
  const configPath = join(dir, "custom-deployment.jsonc");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  await flyUp(config, dir, { buildFrom: true, configPath });
  const calls = readFileSync(fake.log, "utf8");
  assert.match(calls, /storage create --name acme-data --app acme-core --org personal --yes/);
  assert.match(calls, /secrets unset --stage -a acme-core SECURITY_SCREEN_PROXY_TOKEN/);
  assert.ok(calls.indexOf("secrets unset") < calls.indexOf("deploy"));
  assert.ok(calls.indexOf("storage create") < calls.indexOf("deploy"));
  assert.equal(
    JSON.parse(readFileSync(configPath, "utf8")).imageOverrides.core,
    `registry.fly.io/acme-core@sha256:${"b".repeat(64)}`,
  );
  assert.equal(existsSync(join(dir, "qm.config.jsonc")), false);
});

test('--only "slack" explains the virtual service runs in-process on the core', async (t) => {
  const dir = tempDir(t);
  const config: QmConfig = {
    contract: 1,
    orgId: "acme2",
    publicUrl: "https://acme2-core.fly.dev",
    target: "fly",
    region: "sjc",
    flyOrg: "personal",
    services: ["core", "slack"],
    plugins: [],
    skills: [],
    env: {},
    imageOverrides: {},
    sandbox: { app: "acme2-sandboxes" },
  };
  await assert.rejects(
    flyUp(config, dir, { only: ["slack"] }),
    /--only "slack": slack is a virtual service — it runs in-process on the core, so deploy it with --only core/,
  );
});

test("fly up gives the egress proxy public ingress once, before deploying it", async (t) => {
  const dir = tempDir(t);
  const ipsFile = join(dir, "ips");
  const fake = fakeFly(
    dir,
    `if (a.startsWith("apps create")) console.log("already been taken");
else if (a.startsWith("apps list")) console.log(JSON.stringify([{ Name: "acme-core" }, { Name: "acme-egress-proxy" }]));
else if (a.startsWith("secrets list")) console.log("QM_OWNER_CD83933C6C53374D digest\\nCAPABILITY_SECRET digest\\nCORE_SIGNING_SECRET digest");
else if (a.startsWith("ips list")) console.log(fs.existsSync(${JSON.stringify(ipsFile)}) ? fs.readFileSync(${JSON.stringify(ipsFile)}, "utf8") : "[]");
else console.log("ok");`,
  );
  t.after(fake.restore);
  const config: QmConfig = {
    contract: 1,
    orgId: "acme",
    publicUrl: "https://acme.fly.dev",
    target: "fly",
    appPrefix: "acme",
    region: "sjc",
    flyOrg: "personal",
    services: ["core", "egress-proxy"],
    plugins: [],
    skills: [],
    env: {},
    imageOverrides: { "egress-proxy": `registry.fly.io/acme-egress-proxy@sha256:${"c".repeat(64)}` },
    sandbox: { app: "acme-sandboxes" },
  };
  await flyUp(config, dir, { only: ["egress-proxy"] });
  let calls = readFileSync(fake.log, "utf8");
  assert.match(calls, /^ips allocate-v6 -a acme-egress-proxy$/m);
  assert.match(calls, /^ips allocate-v4 --shared -a acme-egress-proxy$/m);
  assert.ok(calls.indexOf("ips allocate-v4") < calls.indexOf("deploy --yes"));

  writeFileSync(fake.log, "");
  writeFileSync(
    ipsFile,
    JSON.stringify([
      { Type: "private_v6", Address: "fdaa::3" },
      { Type: "v6", Address: "2a09:8280:1::1:0" },
      { Type: "shared_v4", Address: "66.241.124.1" },
    ]),
  );
  await flyUp(config, dir, { only: ["egress-proxy"] });
  calls = readFileSync(fake.log, "utf8");
  assert.doesNotMatch(calls, /ips allocate/);
  assert.match(calls, /^deploy --yes .*acme-egress-proxy/m);
});
