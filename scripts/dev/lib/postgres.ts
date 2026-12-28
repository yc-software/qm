import { createHash } from "node:crypto";
import { run } from "./proc.ts";
import { sleep } from "./util.ts";

const POSTGRES_IMAGE =
  "pgvector/pgvector:0.8.1-pg16@sha256:33198da2828a14c30348d2ccb4750833d5ed9a44c88d840a0e523d7417120337";
const POSTGRES_VOLUME = "qm-dev-postgres-data";
const POSTGRES_PORT = "55432";
const POSTGRES_PASSWORD = "qm-dev";

function docker(
  args: string[],
  opts: { input?: string; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return run("docker", args, { input: opts.input, timeoutMs: opts.timeoutMs ?? 120_000 });
}

export async function ensureDockerDaemon(log: (msg: string) => void): Promise<boolean> {
  if ((await run("docker", ["--version"], { timeoutMs: 15_000 })).code !== 0) return false;
  if ((await docker(["info"])).code === 0) return true;
  if ((await run("colima", ["version"], { timeoutMs: 15_000 })).code === 0) {
    log("starting Colima so dev-instance can run local Postgres...");
    await run("colima", ["start"], { timeoutMs: 180_000 });
  }
  return (await docker(["info"])).code === 0;
}

export function localPostgresConfig(worktree: string) {
  const dbName = `qm_dev_${createHash("sha1").update(worktree).digest("hex").slice(0, 12)}`;
  return { dbName, url: `postgres://postgres:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/${dbName}` };
}

export async function readAdminGrants(url: string): Promise<{ count: number; firstPrincipal: string }> {
  const pg = (await import("pg")).default;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const [table] = (await client.query("SELECT to_regclass('public.admin_grants') AS name")).rows;
    if (!table?.name) return { count: 0, firstPrincipal: "" };
    const [row] = (
      await client.query(
        "SELECT COUNT(*)::int AS n, (SELECT principal_id FROM admin_grants WHERE role = 'org_admin' ORDER BY created_at NULLS LAST, principal_id LIMIT 1) AS principal FROM admin_grants",
      )
    ).rows;
    return { count: Number(row?.n ?? 0), firstPrincipal: String(row?.principal ?? "") };
  } finally {
    await client.end();
  }
}

export interface LocalPostgres {
  url: string;
}

export async function ensureLocalPostgres(worktree: string, log: (msg: string) => void): Promise<LocalPostgres> {
  const container = "qm-dev-postgres";
  const { dbName, url } = localPostgresConfig(worktree);

  if (!(await ensureDockerDaemon(log))) throw new Error("docker daemon unavailable");
  const exists = (
    await docker(["ps", "-a", "--filter", `name=^/${container}$`, "--format", "{{.Names}}"])
  ).stdout.trim();
  if (!exists) {
    if ((await docker(["volume", "create", POSTGRES_VOLUME])).code !== 0)
      throw new Error("docker volume create failed");
    const result = await docker([
      "run",
      "-d",
      "--name",
      container,
      "-e",
      `POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
      "-p",
      `127.0.0.1:${POSTGRES_PORT}:5432`,
      "-v",
      `${POSTGRES_VOLUME}:/var/lib/postgresql/data`,
      POSTGRES_IMAGE,
    ]);
    if (result.code !== 0) throw new Error(`docker run failed: ${result.stderr.trim()}`);
  } else if ((await docker(["inspect", "-f", "{{.State.Running}}", container])).stdout.trim() !== "true") {
    if ((await docker(["start", container])).code !== 0) throw new Error("docker start failed");
  }

  let ready = false;
  for (let i = 0; i < 60; i++) {
    if ((await docker(["exec", container, "pg_isready", "-U", "postgres"])).code === 0) {
      ready = true;
      break;
    }
    await sleep(1000);
  }
  if (!ready) throw new Error(`postgres container ${container} never became ready`);

  const existsDb = (
    await docker([
      "exec",
      "-e",
      `PGPASSWORD=${POSTGRES_PASSWORD}`,
      container,
      "psql",
      "-U",
      "postgres",
      "-tAc",
      `SELECT 1 FROM pg_database WHERE datname = '${dbName}'`,
      "postgres",
    ])
  ).stdout.trim();
  if (
    existsDb !== "1" &&
    (await docker(["exec", "-e", `PGPASSWORD=${POSTGRES_PASSWORD}`, container, "createdb", "-U", "postgres", dbName]))
      .code !== 0
  ) {
    throw new Error(`createdb ${dbName} failed`);
  }
  log(`durability: using local Postgres container ${container} database ${dbName}`);
  return { url };
}
