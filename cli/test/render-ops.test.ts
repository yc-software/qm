import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { renderConfigErrors } from "../src/backends/render.ts";
import { deployedRender, writes } from "./render-fixture.ts";

test("Render stops services and resumes them while retaining database and disk", async (t) => {
  const { d, c } = await deployedRender(t);
  await d.backend.down({});
  assert.equal(c.services.get("srv-acme-minio")!.suspended, "suspended");
  assert.ok(c.database);
  assert.equal(c.services.size, 2);
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.ok([...c.services.values()].every((service) => service.suspended === "not_suspended"));
  assert.equal(
    c.calls.slice(mark).some((call) => call.path.endsWith("/deploys") && call.method === "POST"),
    true,
  );
});

test("Render shutdown ignores app services outside the saved project", async (t) => {
  const { d, c } = await deployedRender(t);
  const app = {
    ...c.services.get("srv-acme-core")!,
    id: "srv-other-project-app",
    name: "qm-app-other",
    type: "private_service",
    environmentId: "evm-other-project",
  };
  c.services.set(app.id, app);
  c.envs.set(app.id, { QM_DEPLOYMENT_ID: "00000000-0000-4000-8000-000000000002" });
  const mark = c.calls.length;
  await d.backend.down({});
  assert.equal(app.suspended, "not_suspended");
  assert.ok(c.calls.slice(mark).every((call) => !call.path.startsWith(`/services/${app.id}`)));
});

test("Render protects published apps in owner environments before shutdown or purge", async (t) => {
  const { d, c } = await deployedRender(t);
  const app = {
    ...c.services.get("srv-acme-core")!,
    id: "srv-published-app",
    name: "qm-app-a1",
    environmentId: "evm-owner",
    type: "web_service",
  };
  c.projects.get("prj-acme")!.environmentIds.push("evm-owner");
  c.services.set(app.id, app);
  c.envs.set(app.id, { QM_DEPLOYMENT_ID: "00000000-0000-4000-8000-000000000001" });
  for (const environmentId of ["evm-acme", "evm-owner"]) {
    app.environmentId = environmentId;
    for (const purge of [false, true]) {
      const mark = c.calls.length;
      await assert.rejects(async () => d.backend.down({ purge }), /Published apps still use this deployment/);
      assert.deepEqual(writes(c.calls.slice(mark)), []);
      assert.equal(d.saved().pendingPurge, undefined);
    }
  }
  app.suspended = "suspended";
  await assert.rejects(async () => d.backend.down({ purge: true }), /Published apps still use this deployment/);
  await d.backend.down({});
  assert.ok(c.database);
});

test("Render purge resumes partial deletion and retains the project", async (t) => {
  const { d, c } = await deployedRender(t);
  c.intercept = (call) =>
    call.path === "/services/srv-acme-core" && call.method === "DELETE"
      ? new Response(null, { status: 500 })
      : undefined;
  await assert.rejects(async () => d.backend.down({ purge: true }), /HTTP 500/);
  assert.equal(d.saved().pendingPurge, true);
  assert.ok(c.database);
  await assert.rejects(d.backend.up({ dryRun: false }), /cleanup is incomplete/);
  c.intercept = undefined;
  await d.backend.down({ purge: true });
  assert.equal(c.services.size, 0);
  assert.equal(c.database, undefined);
  assert.equal(c.sandboxGroup?.id, undefined);
  assert.equal(d.saved().sandboxGroupId, undefined);
  assert.equal(c.projects.size, 1);
  assert.deepEqual(d.saved().services, {});
  await d.backend.up({ dryRun: false });
  assert.equal(c.projects.size, 1);
  assert.equal(c.services.size, 2);
  assert.equal(c.sandboxGroup?.id, "sbg-acme");
});

test("Render recovers pending sandbox group creation and refuses purging a default or drifted group", async (t) => {
  const { d, c } = await deployedRender(t);
  const saved = d.saved();
  delete saved.sandboxGroupId;
  saved.pendingCreate = { collection: "sandbox-groups", name: "acme-sandboxes" };
  writeFileSync(join(d.ctx.configDir, "render.resources.json"), JSON.stringify(saved));
  await d.backend.up({ dryRun: false });
  assert.equal(d.saved().sandboxGroupId, "sbg-acme");
  assert.equal(d.saved().pendingCreate, undefined);
  c.sandboxGroup!.isDefault = true;
  await assert.rejects(async () => d.backend.down({ purge: true }), /workspace default/);
  assert.equal(d.saved().pendingPurge, undefined);
  assert.equal(c.services.size, 2);
  c.sandboxGroup!.isDefault = false;
  c.sandboxGroup!.environmentId = "evm-other";
  await assert.rejects(async () => d.backend.status(), /sandbox group does not match/);
});

test("Render secret push targets consumers and keeps managed MinIO credentials", async (t) => {
  const { d, c } = await deployedRender(t);
  c.envs.get("srv-acme-core")!.AWS_SESSION_TOKEN = "old-session";
  writeFileSync(
    join(d.ctx.configDir, ".env"),
    `${readFileSync(join(d.ctx.configDir, ".env"), "utf8")}\nAWS_SESSION_TOKEN=\n`,
  );
  await d.backend.secretsPush();
  assert.equal(c.envs.get("srv-acme-core")!.AWS_SESSION_TOKEN, "old-session");
  await d.backend.up({ dryRun: false });
});

test("Render updates retain stored operator secrets for the core", async (t) => {
  const { d, c } = await deployedRender(t);
  c.envs.get("srv-acme-core")!.RESEND_API_KEY = "re_stored_only";
  await d.backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-core")!.RESEND_API_KEY, "re_stored_only");
});

test("Render rejects disk shrink, plain HTTP URLs, and an apex and www pair", async (t) => {
  const { d } = await deployedRender(t);
  d.ctx.config.render!.storage.diskSizeGB = 1;
  await assert.rejects(d.backend.up({ dryRun: false }), /cannot shrink/);
  for (const publicUrl of ["http://qm.example.com", "https://qm.example.com:8443"]) {
    d.ctx.config.publicUrl = publicUrl;
    assert.ok(
      renderConfigErrors(d.ctx.config, []).some((error) => /HTTPS origin URLs on port 443/.test(error.message)),
    );
  }
  d.ctx.config.publicUrl = "https://qm.example.com";
  d.ctx.config.apiUrl = "https://qm.example.com/";
  assert.deepEqual(renderConfigErrors(d.ctx.config, []), []);
  d.ctx.config.apiUrl = "https://www.qm.example.com";
  assert.ok(renderConfigErrors(d.ctx.config, []).some((error) => /www subdomain/.test(error.message)));
  d.ctx.config.apiUrl = "https://api.qm.example.com";
  assert.deepEqual(renderConfigErrors(d.ctx.config, []), []);
});
