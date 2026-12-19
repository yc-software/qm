import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hostingProvider } from "../src/backends/registry.ts";
import { renderMinioInitCommand } from "../src/render-minio.ts";
import { deployedRender, fakeRender, writes } from "./render-fixture.ts";

test("MinIO initialization executes as Render job arguments, re-attaches its policy, and reports failed operations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qm-minio-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(
    join(dir, "timeout"),
    `#!/bin/sh
shift 5
exec "$@"
`,
  );
  writeFileSync(
    join(dir, "mc"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$QM_TEST_MC_LOG"
case "$*" in
  *'alias set'*)
    read -r user
    read -r password
    [ "$user" = "$MINIO_ROOT_USER" ] && [ "$password" = "$MINIO_ROOT_PASSWORD" ] || exit 1
    ;;
  *'admin user add'*)
    read -r secret
    [ "$secret" = "$QM_STORAGE_SECRET_KEY" ] || exit 1
    ;;
  *'admin policy attach'*)
    [ -e "$QM_TEST_MC_STATE" ] && exit 1
    : > "$QM_TEST_MC_STATE"
    ;;
  *'admin policy detach'*)
    rm -f "$QM_TEST_MC_STATE"
    ;;
esac
if [ "$QM_TEST_FAIL" = 1 ]; then printf 'AccessDenied\\n' >&2; exit 42; fi
`,
  );
  for (const name of ["timeout", "mc"]) chmodSync(join(dir, name), 0o755);
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    MINIO_ROOT_USER: "test-root",
    MINIO_ROOT_PASSWORD: "test-root-password",
    QM_STORAGE_SECRET_KEY: "test-storage-secret",
    QM_TEST_MC_LOG: log,
    QM_TEST_MC_STATE: join(dir, "attached"),
    QM_TEST_FAIL: "0",
  };
  const [shell, ...args] = renderMinioInitCommand("minio-private").split(" ");
  assert.equal(shell, "/bin/sh");
  assert.equal(args.length, 2);
  assert.doesNotMatch(args[1]!, /[\s"']/);
  const result = spawnSync(shell, args, { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "MinIO storage is ready\n");
  const operations = readFileSync(log, "utf8");
  assert.match(operations, /alias set qm http:\/\/minio-private:9000/);
  assert.match(operations, /mb --ignore-existing qm\/qm-storage/);
  assert.match(operations, /admin policy attach qm qm-storage --user qm-storage/);
  for (const secret of [env.MINIO_ROOT_PASSWORD, env.QM_STORAGE_SECRET_KEY]) assert.ok(!operations.includes(secret));
  const rerunLog = join(dir, "rerun-calls");
  const rerun = spawnSync(shell, args, { encoding: "utf8", env: { ...env, QM_TEST_MC_LOG: rerunLog } });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(rerun.stdout, "MinIO storage is ready\n");
  assert.match(
    readFileSync(rerunLog, "utf8"),
    /admin policy attach qm qm-storage --user qm-storage\n[^\n]*admin policy detach qm qm-storage --user qm-storage\n[^\n]*admin policy attach qm qm-storage --user qm-storage\n$/,
  );
  const failed = spawnSync(shell, args, { encoding: "utf8", env: { ...env, QM_TEST_FAIL: "1" } });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /MinIO initialization failed: root connection/);
  assert.match(failed.stderr, /AccessDenied/);
  assert.match(failed.stderr, /exit 42/);
  assert.equal(failed.stdout, "");
});

test("Render up retains MinIO until its upgrade is explicit", async (t) => {
  const { d, c } = await deployedRender(t);
  const services = d.saved().services;
  d.setCommit("c".repeat(40));
  await d.backend.up({ dryRun: false });
  assert.deepEqual(d.saved().services, services);
  assert.equal(c.deploys.get("srv-acme-core")!.commit!.id, "c".repeat(40));
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
  const provider = hostingProvider("render");
  await d.backend.up(provider.upOptions(d.ctx, { "upgrade-minio": true }, false));
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "c".repeat(40));
  d.setCommit("d".repeat(40));
  await d.backend.up({ dryRun: false });
  assert.equal(c.deploys.get("srv-acme-core")!.commit!.id, "d".repeat(40));
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "c".repeat(40));
});

test("Render retains the MinIO source when the QM repository and branch change", async (t) => {
  const { d, c } = await deployedRender(t);
  d.setCommit("c".repeat(40));
  d.ctx.config.render!.source = { repo: "https://github.com/acme/qm-next", branch: "release" };
  await d.backend.up({ dryRun: false });
  assert.equal(c.services.get("srv-acme-minio")!.repo, "https://github.com/acme/qm");
  assert.equal(c.services.get("srv-acme-minio")!.branch, "main");
  assert.equal(c.services.get("srv-acme-core")!.repo, "https://github.com/acme/qm-next");
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
  await d.backend.up({ dryRun: false, upgradeMinio: true });
  assert.equal(c.services.get("srv-acme-minio")!.repo, "https://github.com/acme/qm-next");
  assert.equal(c.services.get("srv-acme-minio")!.branch, "release");
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "c".repeat(40));
});

for (const failure of ["build", "status"]) {
  test(`Render retries the selected MinIO source after an explicit upgrade ${failure} failure`, async (t) => {
    const { d, c } = await deployedRender(t);
    d.setCommit("c".repeat(40));
    d.ctx.config.render!.source = { repo: "https://github.com/acme/qm-next", branch: "release" };
    if (failure === "build") c.nextDeployStatus = "build_failed";
    else
      c.intercept = ({ path, method }) =>
        path.startsWith("/services/srv-acme-minio/deploys/") &&
        method === "GET" &&
        c.deploys.get("srv-acme-minio")?.commit?.id === "c".repeat(40)
          ? new Response(null, { status: 403 })
          : undefined;
    await assert.rejects(d.backend.up({ dryRun: false, upgradeMinio: true }), /build_failed|HTTP 403/);
    assert.deepEqual(d.saved().minioSource, {
      repo: "https://github.com/acme/qm-next",
      branch: "release",
      commit: "c".repeat(40),
    });
    assert.equal(c.deploys.get("srv-acme-minio")!.status, failure === "build" ? "build_failed" : "live");
    c.nextDeployStatus = "live";
    c.intercept = undefined;
    d.setCommit("d".repeat(40));
    const mark = c.calls.length;
    await hostingProvider("render").createBackend(d.ctx).up({ dryRun: false });
    const storageDeploys = writes(c.calls.slice(mark)).filter(
      (call) => call.path === "/services/srv-acme-minio/deploys",
    );
    assert.equal(storageDeploys.length, Number(failure === "build"));
    assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "c".repeat(40));
    assert.equal(c.services.get("srv-acme-minio")!.repo, "https://github.com/acme/qm-next");
    assert.equal(c.services.get("srv-acme-minio")!.branch, "release");
    assert.equal(c.deploys.get("srv-acme-core")!.commit!.id, "d".repeat(40));
  });
}

test("Render refuses to change an unknown MinIO version without an explicit upgrade", async (t) => {
  const { d, c } = await deployedRender(t);
  const saved = d.saved();
  delete saved.minioSource;
  writeFileSync(join(d.ctx.configDir, "render.resources.json"), JSON.stringify(saved));
  d.setCommit("c".repeat(40));
  const mark = c.calls.length;
  await assert.rejects(d.backend.up({ dryRun: false }), /MinIO has no saved Git source.*render.resources.json/);
  assert.ok(!writes(c.calls.slice(mark)).some((call) => call.path === "/services/srv-acme-minio/deploys"));
});

test("Render waits for MinIO initialization before deploying core and retries a failed job", async (t) => {
  const { d, c } = fakeRender(t);
  c.nextJobStatus = "failed";
  await assert.rejects(d.backend.up({ dryRun: false }), /MinIO initialization job.*failed/);
  assert.equal(
    c.calls.some((call) => call.method === "POST" && call.path === "/services/srv-acme-core/deploys"),
    false,
  );
  const before = c.calls.length;
  c.nextJobStatus = "succeeded";
  await d.backend.up({ dryRun: false });
  const writesAfter = writes(c.calls.slice(before));
  assert.equal(
    writesAfter.some((call) => call.path === "/services"),
    false,
  );
  const initialized = writesAfter.findIndex((call) => call.path === "/services/srv-acme-minio/jobs");
  const coreDeploy = writesAfter.findIndex((call) => call.path === "/services/srv-acme-core/deploys");
  assert.ok(initialized >= 0 && coreDeploy > initialized);
  const command = (writesAfter[initialized]!.body as { startCommand: string }).startCommand;
  const env = c.envs.get("srv-acme-minio")!;
  for (const secret of [env.MINIO_ROOT_PASSWORD!, env.QM_STORAGE_SECRET_KEY!])
    assert.equal(command.includes(secret), false);
});
