import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { renderMinioCommand, renderMinioInitCommand } from "../cli/src/render-minio.ts";

const execute = promisify(execFile);
const minioContext = fileURLToPath(new URL("../deploy/render-minio", import.meta.url));
const skip = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 });
    return false;
  } catch {
    return "start a Docker daemon to run the MinIO script tests";
  }
})();

interface ShellResult {
  status: number;
  stdout: string;
  stderr: string;
}

async function docker(...args: string[]): Promise<string> {
  return (await execute("docker", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })).stdout;
}

function run(args: string[]): Promise<ShellResult> {
  return execute("docker", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
      if (typeof error.code !== "number") throw error;
      return { status: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    },
  );
}

test("MinIO scripts initialize and re-run idempotently on the pinned image", { skip, timeout: 300_000 }, async (t) => {
  const image = (await docker("build", "--quiet", "--file", `${minioContext}/Dockerfile`, minioContext)).trim();
  const tools = await run([
    "run",
    "--rm",
    "--entrypoint",
    "/bin/sh",
    image,
    "-c",
    "command -v sh mc timeout mktemp base64",
  ]);
  assert.equal(
    tools.status,
    0,
    `the MinIO image lacks a tool the Render job scripts need: ${tools.stdout}${tools.stderr}`,
  );
  const container = `qm-minio-${randomUUID()}`;
  const storageSecret = randomUUID();
  await docker(
    "run",
    "--detach",
    "--name",
    container,
    "--publish",
    "127.0.0.1::9000",
    "--mount",
    "type=tmpfs,destination=/data,tmpfs-mode=1777",
    "--env",
    "MINIO_ROOT_USER=test-root",
    "--env",
    `MINIO_ROOT_PASSWORD=${randomUUID()}`,
    "--env",
    `QM_STORAGE_SECRET_KEY=${storageSecret}`,
    "--entrypoint",
    "/bin/sh",
    image,
    "-c",
    renderMinioCommand,
  );
  t.after(() => docker("rm", "--force", container));
  const renderJob = (command: string) => {
    const words = command.split(" ");
    for (const word of words) assert.doesNotMatch(word, /[\s"']/, command);
    return run(["exec", container, ...words]);
  };
  const endpoint = `http://${(await docker("port", container, "9000/tcp")).split("\n")[0]!.trim()}`;
  const deadline = Date.now() + 120_000;
  while (
    !(await fetch(`${endpoint}/minio/health/live`, { signal: AbortSignal.timeout(1_000) }).then(
      (response) => response.ok,
      () => false,
    ))
  ) {
    assert.equal((await docker("inspect", "--format", "{{.State.Running}}", container)).trim(), "true");
    assert.ok(Date.now() < deadline, "MinIO did not become healthy");
    await delay(250);
  }

  const init = renderMinioInitCommand("localhost");
  for (const attempt of [1, 2]) {
    const result = await renderJob(init);
    assert.equal(result.status, 0, `initialization attempt ${attempt}: ${result.stderr}`);
    assert.equal(result.stdout, "MinIO storage is ready\n");
  }
});
