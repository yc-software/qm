import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderConfigErrors } from "../src/backends/render.ts";
import { loadConfigAt, parseConfigJson } from "../src/config.ts";
import { renderScaffold } from "../src/provider-scaffold.ts";
import { renderMinioCommand } from "../src/render-minio.ts";
import { runChecks } from "../src/commands/check.ts";
import { deployedRender, deployment, fakeRender, writes } from "./render-fixture.ts";

test("Render validates local inputs before creating provider-managed values", async (t) => {
  const { d, c } = fakeRender(t);
  assert.doesNotMatch(readFileSync(join(d.ctx.configDir, ".env"), "utf8"), /PUBLIC_API_URL|DATABASE_URL/);
  await d.backend.doctor!();
  await d.backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-core")!.PUBLIC_API_URL, "https://acme-core-assigned.onrender.com");
  assert.ok(c.envs.get("srv-acme-core")!.DATABASE_URL);
});

test("Render rejects invalid operator values before deployment or secret updates", async (t) => {
  const { d, c } = await deployedRender(t);
  const path = join(d.ctx.configDir, ".env");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(/^CORE_SIGNING_SECRET=.*$/m, "CORE_SIGNING_SECRET=replace-me"),
  );
  for (const operation of [
    () => d.backend.doctor!(),
    () => d.backend.up({ dryRun: false }),
    () => d.backend.secretsPush(),
  ]) {
    c.calls.length = 0;
    await assert.rejects(async () => operation(), /Required secrets are missing: CORE_SIGNING_SECRET/);
    assert.ok(c.calls.every((call) => call.method === "GET"));
  }
});

test("Render accepts null empty lists for projects, Postgres, and services", async (t) => {
  const { d, c } = fakeRender(t);
  const resources = new Set(["/projects", "/postgres", "/services"]);
  const received = new Set<string>();
  c.intercept = ({ path, method }) => {
    if (method !== "GET" || !resources.has(path)) return undefined;
    received.add(path);
    return Response.json(null);
  };
  await d.backend.up({ dryRun: false });
  assert.deepEqual(received, resources);
  assert.equal(c.projects.size, 1);
  assert.ok(c.database);
  assert.equal(c.services.size, 2);
});

test("Render appRegion changes the app creation default without moving deployment resources", async (t) => {
  const { d, c } = await deployedRender(t);
  const resources = { ...d.saved().services };
  d.ctx.config.render!.appRegion = "virginia";
  await d.backend.up({ dryRun: false });
  assert.deepEqual(d.saved().services, resources);
  assert.equal(c.envs.get("srv-acme-core")!.RENDER_APP_REGION, "virginia");
  assert.equal(c.envs.get("srv-acme-core")!.RENDER_REGION, "oregon");
  assert.equal(c.database?.region, "oregon");
  for (const service of c.services.values()) assert.equal(service.serviceDetails.region, "oregon");
  d.ctx.config.env.core = { ...d.ctx.config.env.core, RENDER_APP_REGION: "ohio" };
  assert.ok(renderConfigErrors(d.ctx.config, []).some((error) => /RENDER_APP_REGION=virginia/.test(error.message)));
  delete d.ctx.config.env.core.RENDER_APP_REGION;
  d.ctx.config.secretEnv = { core: { RENDER_APP_REGION: "CUSTOM_APP_REGION" } };
  assert.ok(renderConfigErrors(d.ctx.config, []).some((error) => /RENDER_APP_REGION.*secretEnv/.test(error.message)));
});

test("Render doctor checks Sandboxes and Shared Filesystems permissions", async (t) => {
  const { d, c } = fakeRender(t);
  for (const blocked of ["/owners/tea-acme", "/sandbox-groups", "/shared-filesystems"]) {
    c.intercept = (call) =>
      call.path === blocked ? Response.json({ message: "forbidden" }, { status: 403 }) : undefined;
    await assert.rejects(async () => d.backend.doctor!(), /Sandboxes and Shared Filesystems read\/write permissions/);
  }
  c.intercept = undefined;
  await d.backend.doctor!();
});

test("Render rejects a non-array list with a clear error", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = (call) =>
    call.path === "/services" && call.method === "GET" ? Response.json({ unexpected: true }) : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), {
    message: "Render GET /services returned an invalid list response",
  });
});

test("Render creates one project and wires MinIO credentials, URLs, Postgres, and repeat deployments", async (t) => {
  const { d, c } = await deployedRender(t);
  assert.equal(c.projects.size, 1);
  assert.equal(c.services.size, 2);
  assert.equal(c.services.get("srv-acme-core")!.serviceDetails.healthCheckPath, "/healthz");
  assert.equal(d.saved().environmentId, "evm-acme");
  const minio = c.envs.get("srv-acme-minio")!;
  const core = c.envs.get("srv-acme-core")!;
  assert.equal(core.AWS_SECRET_ACCESS_KEY, minio.QM_STORAGE_SECRET_KEY);
  assert.notEqual(minio.MINIO_ROOT_PASSWORD, core.AWS_SECRET_ACCESS_KEY);
  assert.equal(core.AWS_ACCESS_KEY_ID, "qm-storage");
  assert.equal(core.AWS_ENDPOINT_URL_S3, "https://acme-minio-assigned.onrender.com");
  assert.equal(core.RENDER_PROJECT_ID, "prj-acme");

  assert.equal(core.RENDER_ENVIRONMENT_ID, "evm-acme");
  assert.equal(core.DATABASE_URL, "postgresql://qm:private-password@pg/qm");
  assert.equal(core.PUBLIC_API_URL, "https://acme-core-assigned.onrender.com");
  assert.equal(minio.MINIO_API_CORS_ALLOW_ORIGIN, "https://acme-core-assigned.onrender.com");
  assert.equal(minio.MINIO_BROWSER, "off");
  assert.equal(
    c.services.get("srv-acme-minio")!.serviceDetails.envSpecificDetails.dockerfilePath,
    "deploy/render-minio/Dockerfile",
  );
  assert.equal(c.services.get("srv-acme-minio")!.serviceDetails.envSpecificDetails.dockerCommand, renderMinioCommand);
  for (const [id, env] of c.envs)
    if (id !== "srv-acme-minio") {
      assert.equal(env.MINIO_ROOT_PASSWORD, undefined);
      assert.equal(env.QM_STORAGE_SECRET_KEY, undefined);
    }
  const disk = readFileSync(join(d.ctx.configDir, "render.resources.json"), "utf8");
  for (const secret of [minio.MINIO_ROOT_PASSWORD!, minio.QM_STORAGE_SECRET_KEY!, "private-password", "e".repeat(64)])
    assert.equal(disk.includes(secret), false);
  const first = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.ok(writes(c.calls.slice(first)).some((call) => call.path === "/services/srv-acme-core/deploys"));
  assert.ok(!writes(c.calls.slice(first)).some((call) => call.path === "/services/srv-acme-minio/deploys"));
  assert.equal(core.WORKERS, undefined);
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, minio.MINIO_ROOT_PASSWORD);
});

test("Render plan needs no API calls, Git repository, or state file", async (t) => {
  const { d, c } = fakeRender(t);
  await d.backend.up({ dryRun: true });
  assert.equal(c.calls.length, 0);
  assert.equal(existsSync(join(d.ctx.configDir, "render.resources.json")), false);
});

test("Render names the last probe result when core never becomes ready", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = (call) => (call.path === "/healthz" ? new Response("starting", { status: 503 }) : undefined);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 17) });
  let outcome: unknown;
  const run = d.backend.up({ dryRun: false }).then(
    () => (outcome = "ready"),
    (error: unknown) => (outcome = error),
  );
  for (let i = 0; i < 2000 && outcome === undefined; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(3_000);
  }
  await run;
  assert.match(
    String((outcome as Error).message),
    /core readiness did not become ready in 20 minutes \(last result: HTTP 503\)/,
  );
});

test("Render config rejects retired compute plan names and names their replacements", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qm-render-plans-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = parseConfigJson(
    renderScaffold.renderConfig("acme", "anthropic", "resend", { repo: "https://github.com/acme/qm", branch: "main" }),
  ) as Record<string, any>;
  raw.render.workspaceId = "tea-acme";
  raw.render.postgresPlan = "standard";
  delete raw.modelProvider;
  delete raw.secretEnv;
  const configPath = join(dir, "qm.config.jsonc");
  const load = (render: Record<string, unknown>) => {
    writeFileSync(configPath, JSON.stringify({ ...raw, render: { ...raw.render, ...render } }));
    return loadConfigAt(configPath).config.render!;
  };
  assert.equal(load({}).postgresPlan, "standard");
  assert.throws(
    () => load({ corePlan: "standard" }),
    /render\.corePlan standard is a retired Render plan name; use 1c-2g/,
  );
  assert.throws(() => load({ servicePlan: "starter" }), /render\.servicePlan starter is a retired.*use 0\.5c-512mb/);
  assert.throws(() => load({ storage: { plan: "pro" } }), /render\.storage\.plan pro is a retired.*use 2c-4g/);
});

test("Render builds QM services and MinIO from Git", async (t) => {
  const { d, c } = fakeRender(t, true);
  d.ctx.config.render!.source = { repo: "https://github.com/acme/qm", branch: "render-test" };
  await d.backend.up({ dryRun: false });
  const saved = d.saved();
  assert.equal(c.services.size, 2);
  for (const service of c.services.values()) {
    if (service.id === "srv-acme-minio") continue;
    assert.equal(service.repo, "https://github.com/acme/qm");
    assert.equal(service.branch, "render-test");
    assert.equal(service.imagePath, undefined);
    assert.equal(service.serviceDetails.runtime, "docker");
    assert.equal(service.autoDeploy, "no");
  }
  assert.equal(
    c.services.get("srv-acme-minio")!.serviceDetails.envSpecificDetails.dockerfilePath,
    "deploy/render-minio/Dockerfile",
  );
  assert.equal(c.services.get("srv-acme-minio")!.serviceDetails.runtime, "docker");
  assert.equal(c.services.get("srv-acme-minio")!.repo, "https://github.com/acme/qm");
  assert.deepEqual(c.services.get("srv-acme-core")!.serviceDetails.envSpecificDetails, {
    dockerCommand: "env PORT=8080 node src/render/start.ts",
    dockerfilePath: "deploy/core/Dockerfile",
    dockerContext: ".",
  });
  assert.equal(c.envs.get("srv-acme-core")!.RENDER_DEPLOY_REPO, "https://github.com/acme/qm");
  assert.equal(c.envs.get("srv-acme-core")!.RENDER_DEPLOY_BRANCH, "render-test");
  c.services.get("srv-acme-minio")!.serviceDetails.plan = "starter";
  c.services.get("srv-acme-core")!.serviceDetails.plan = "pro";
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.deepEqual(d.saved().services, saved.services);
  const changes = writes(c.calls.slice(mark));
  assert.ok(changes.some((call) => call.path === "/services/srv-acme-core/deploys" && call.method === "POST"));
  assert.ok(!changes.some((call) => call.path === "/services/srv-acme-minio/deploys"));
  assert.ok(!changes.some((call) => call.path === "/services/srv-acme-minio" && call.method === "PATCH"));
  assert.ok(!changes.some((call) => call.path === "/services/srv-acme-core" && call.method === "PATCH"));
});

for (const [status, plan] of [
  ["build_failed", undefined],
  ["update_failed", "4c-8g"],
] as const)
  test(`Render recovers from ${status} without new services`, async (t) => {
    const { d, c } = fakeRender(t);
    if (plan) {
      await d.backend.up({ dryRun: false });
      d.ctx.config.render!.corePlan = plan;
    }
    c.nextDeployStatus = status;
    await assert.rejects(d.backend.up({ dryRun: false }), new RegExp(status));
    if (plan) assert.equal(c.services.get("srv-acme-core")!.serviceDetails.plan, plan);
    const mark = c.calls.length;
    c.nextDeployStatus = "live";
    await d.backend.up({ dryRun: false });
    assert.ok(
      c.calls.slice(mark).some((call) => call.path === "/services/srv-acme-core/deploys" && call.method === "POST"),
    );
    assert.equal(c.services.size, 2);
    assert.equal(c.calls.filter((call) => call.path === "/services" && call.method === "POST").length, 2);
  });

test("Render serves the web UI and sign-in from core's public service and wires the embedded broker", async (t) => {
  const { d, c } = await deployedRender(t, true);
  const core = c.envs.get("srv-acme-core")!;
  assert.equal(c.services.get("srv-acme-core")!.type, "web_service");
  assert.equal(d.ctx.config.publicUrl, "https://acme-core-assigned.onrender.com");
  assert.equal(d.ctx.config.apiUrl, "https://acme-core-assigned.onrender.com");
  assert.equal(core.PORT, "8000");
  assert.equal(core.PUBLIC_PORT, "8000");
  assert.equal(core.PUBLIC_WEB_URL, "https://acme-core-assigned.onrender.com");
  assert.equal(core.PUBLIC_API_URL, "https://acme-core-assigned.onrender.com");
  assert.equal(core.AUTH_ISSUER, "https://acme-core-assigned.onrender.com/idp");
  assert.equal(core.OIDC_ALLOWED_EMAIL_DOMAIN, "example.com");
  assert.equal(core.AUTH_CLIENT_SECRET, core.OIDC_CLIENT_SECRET);
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_BROWSER, "off");
});

test("Render leaves the old web UI and portal services for the operator to delete and then forgets them", async (t) => {
  const { d, c } = await deployedRender(t, true);
  const core = c.services.get("srv-acme-core")!;
  const saved = d.saved();
  for (const name of ["web-ui", "portal"]) {
    const id = `srv-acme-${name}`;
    c.services.set(id, {
      ...core,
      id,
      name: `acme-${name}`,
      slug: `acme-${name}-assigned`,
      serviceDetails: { ...core.serviceDetails, url: `https://acme-${name}-assigned.onrender.com` },
    });
    saved.services[name] = { id, name: `acme-${name}`, type: "web_service" };
  }
  writeFileSync(join(d.ctx.configDir, "render.resources.json"), JSON.stringify(saved));
  d.ctx.config.publicUrl = "https://acme-portal-assigned.onrender.com";
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (message: string) => void lines.push(String(message)));
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  log.mock.restore();
  assert.equal(
    c.calls.slice(mark).some((call) => call.method !== "GET" && /srv-acme-(web-ui|portal)/.test(call.path)),
    false,
  );
  assert.ok(
    lines.some((line) => line.includes("Retained services outside the current config: web-ui, portal")),
    lines.join("\n"),
  );
  assert.equal(d.ctx.config.publicUrl, "https://acme-core-assigned.onrender.com");
  c.services.delete("srv-acme-web-ui");
  c.services.delete("srv-acme-portal");
  await d.backend.up({ dryRun: false });
  assert.deepEqual(Object.keys(d.saved().services).sort(), ["core", "minio"]);
});

test("Render restores remote drift and grows storage without replacing resources", async (t) => {
  const { d, c } = await deployedRender(t);
  const root = c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD;
  c.services.get("srv-acme-core")!.imagePath = "example.com/wrong:latest";
  c.envs.get("srv-acme-core")!.DEPLOY_PROVIDER = "fly";
  d.setCommit("c".repeat(40));
  d.ctx.config.render!.storage.diskSizeGB = 20;
  d.ctx.config.render!.postgresDiskSizeGB = 20;
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-core")!.DEPLOY_PROVIDER, "render");
  assert.equal(c.services.get("srv-acme-minio")!.serviceDetails.disk!.sizeGB, 20);
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
  assert.equal(c.database!.diskSizeGB, 20);
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, root);
  assert.equal(
    c.calls.slice(mark).some((call) => call.path === "/services" && call.method === "POST"),
    false,
  );
});

test("Render preflight rejects a source-only plugin with the bundled storage name", (t) => {
  const d = deployment(t);
  const plugin = join(d.ctx.configDir, "plugins", "minio");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "Dockerfile"), "FROM node:24\n");
  assert.throws(
    () => runChecks(d.ctx.config, d.ctx.configDir, d.ctx.sandboxDir, { report: false }),
    /plugin minio conflicts/,
  );
});

test("Render branch resolution keeps Git diagnostics before cloud changes", async (t) => {
  const { d, c } = fakeRender(t);
  writeFileSync(
    join(d.ctx.configDir, "bin", "git"),
    "#!/bin/sh\nprintf 'fatal: could not resolve host review.invalid\\n' >&2\nexit 128\n",
  );
  await assert.rejects(
    d.backend.up({ dryRun: false }),
    /Cannot resolve Render Git branch.*fatal: could not resolve host review.invalid/s,
  );
  assert.deepEqual(c.calls, []);
});

test("Render deployment accepts a Git ref that contains non-breaking space", async (t) => {
  const { d, c } = fakeRender(t);
  d.ctx.config.render!.source.branch = "fix/non\u00a0breaking";
  await d.backend.up({ dryRun: false });
  assert.equal(c.services.get("srv-acme-core")!.branch, d.ctx.config.render!.source.branch);
  assert.equal(c.runtimeEnvs.get("srv-acme-core")!.GIT_SHA, "a".repeat(40));
});
