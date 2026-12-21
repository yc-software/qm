import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import pg from "pg";
import { RenderApiError, renderClient } from "../cli/src/render-api.ts";
import { RENDER_DATA_DIR, renderAppDataFsName } from "../src/deploy/render-runner-image.ts";
import { pgConnectionOptions } from "../src/persistence/pg-pool.ts";
import { createSdkRenderClient, type RenderClient } from "../src/sandbox/render-client.ts";
import { makeTar } from "../src/sandbox/tar.ts";
import { sleep } from "../src/util/async.ts";
import { errMessage, execFailure, reportFailureAs } from "../src/util/errors.ts";

const execFileAsync = promisify(execFile);
const SUSPEND_TIMEOUT_MS = 10 * 60_000;
const RESTORE_TIMEOUT_MS = 30 * 60_000;
const HELPER_TIMEOUT_MS = 10 * 60_000;
const HELPER_LIFETIME_SEC = 3600;
const LITESTREAM_MAX_BUFFER = 64 * 1024 * 1024;

interface LegacyRow {
  tenant_id: string;
  id: string;
  json: {
    serviceId?: string;
    environmentId?: string;
  };
}

export interface MigrateLegacyRenderAppsOptions {
  databaseUrl: string;
  apiKey: string;
  workspaceId: string;
  apply: boolean;
  allowEmpty?: boolean;
  appId?: string;
  s3?: {
    bucket: string;
    endpoint: string;
    region?: string;
    prefix?: string;
  };
  sandboxClient?: RenderClient;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  suspendTimeoutMs?: number;
  litestreamBin?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export interface MigrateLegacyRenderAppsResult {
  scanned: number;
  migrated: number;
  restoredDatabases: number;
}

export async function migrateLegacyRenderApps(
  opts: MigrateLegacyRenderAppsOptions,
): Promise<MigrateLegacyRenderAppsResult> {
  const request = renderClient(opts.apiKey, opts.fetchImpl);
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const suspendTimeoutMs = opts.suspendTimeoutMs ?? SUSPEND_TIMEOUT_MS;
  const log = opts.log ?? console.log;

  async function apiRequest<T>(
    method: string,
    path: string,
    body?: unknown,
    allowStatuses: readonly number[] = [],
  ): Promise<T | null> {
    try {
      return (await request<T | undefined>(path, method, body)) ?? null;
    } catch (error) {
      if (error instanceof RenderApiError && allowStatuses.includes(error.status)) return null;
      throw error;
    }
  }

  async function suspendService(serviceId: string): Promise<void> {
    const path = `/services/${encodeURIComponent(serviceId)}`;
    await apiRequest("POST", `${path}/suspend`, undefined, [404]);
    const deadline = Date.now() + suspendTimeoutMs;
    for (;;) {
      const service = await apiRequest<{ suspended?: string }>("GET", path, undefined, [404]);
      if (!service || service.suspended === "suspended") return;
      if (Date.now() >= deadline) throw new Error(`Legacy Render web service ${serviceId} did not suspend in time`);
      await sleep(pollIntervalMs);
    }
  }

  async function restoreSqlite(appId: string): Promise<Uint8Array | null> {
    if (!opts.s3?.bucket || !opts.s3?.endpoint) return null;
    const dir = await mkdtemp(join(tmpdir(), "qm-render-migrate-"));
    try {
      await chmod(dir, 0o700);
      const sqlitePath = join(dir, "app.db");
      const configPath = join(dir, "litestream.json");
      await writeFile(
        configPath,
        JSON.stringify({
          dbs: [
            {
              path: sqlitePath,
              replicas: [
                {
                  type: "s3",
                  bucket: opts.s3.bucket,
                  path: `${opts.s3.prefix ?? ""}app-data/${appId}/litestream`,
                  region: opts.s3.region ?? "us-east-1",
                  endpoint: opts.s3.endpoint,
                  "force-path-style": true,
                },
              ],
            },
          ],
        }),
        { mode: 0o600 },
      );
      try {
        await execFileAsync(
          opts.litestreamBin ?? "litestream",
          ["restore", "-config", configPath, "-no-expand-env", "-if-replica-exists", "-if-db-not-exists", sqlitePath],
          {
            ...(opts.env ? { env: opts.env } : {}),
            timeout: RESTORE_TIMEOUT_MS,
            killSignal: "SIGKILL",
            maxBuffer: LITESTREAM_MAX_BUFFER,
          },
        );
      } catch (error) {
        const detail = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
        throw new Error(`Legacy Render SQLite restore failed for ${appId}: ${detail || errMessage(error)}`, {
          cause: error,
        });
      }
      const exists = await stat(sqlitePath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      return exists ? await readFile(sqlitePath) : null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(
        reportFailureAs("Remove Render migration scratch directory", undefined, appId),
      );
    }
  }

  async function deleteLegacyResources(serviceId?: string, environmentId?: string): Promise<void> {
    if (serviceId) {
      await apiRequest("DELETE", `/services/${encodeURIComponent(serviceId)}`, undefined, [404]);
    }
    if (environmentId) {
      const path = `/environments/${encodeURIComponent(environmentId)}`;
      await apiRequest("PATCH", path, { protectedStatus: "unprotected" }, [403, 404]);
      await apiRequest("DELETE", path, undefined, [404]);
    }
  }

  const pool = new pg.Pool(pgConnectionOptions(opts.databaseUrl));
  try {
    const { rows } = await pool.query<LegacyRow>(
      `SELECT tenant_id, id, json
         FROM render_deploy_bodies
        WHERE NOT (json ? 'sandboxId')
          AND json ?| ARRAY['serviceId', 'environmentId']
          AND ($1::text IS NULL OR id = $1)
        ORDER BY tenant_id, id`,
      [opts.appId ?? null],
    );
    if (!opts.apply) {
      for (const row of rows) {
        log(
          `[dry-run] ${row.id} (tenant=${row.tenant_id}, serviceId=${row.json.serviceId ?? "none"}, environmentId=${row.json.environmentId ?? "none"})`,
        );
      }
      if (rows.length > 0) {
        log(
          "[dry-run] Note: --apply restores only /data/app.db from Litestream before deleting each legacy Render Web Service and its persistent disk. Back up any other files stored under /data before running --apply.",
        );
      }
      return { scanned: rows.length, migrated: 0, restoredDatabases: 0 };
    }
    if (!opts.s3?.bucket || !opts.s3?.endpoint) {
      throw new Error(
        "Refusing --apply without S3_BUCKET and AWS_ENDPOINT_URL_S3: Litestream restore settings are required to migrate /data/app.db before deleting legacy Render Web Services.",
      );
    }
    const client = opts.sandboxClient ?? createSdkRenderClient({ apiKey: opts.apiKey, workspaceId: opts.workspaceId });
    let migrated = 0;
    let restoredDatabases = 0;

    async function uploadDatabase(appId: string, sqliteBytes: Uint8Array): Promise<boolean> {
      const fsName = renderAppDataFsName(appId);
      const helper = await client.create({
        name: `qm-migrate-${appId.toLowerCase()}`,
        plan: "1c-2g",
        lifetimeSec: HELPER_LIFETIME_SEC,
        sharedFilesystems: [{ name: fsName, mountPath: RENDER_DATA_DIR }],
      });
      try {
        const signal = AbortSignal.timeout(HELPER_TIMEOUT_MS);
        const check = await client.execCommand(
          helper.id,
          `test -f ${RENDER_DATA_DIR}/app.db && echo present || echo absent`,
          signal,
        );
        if (check.exitCode !== 0)
          throw execFailure("Check Render shared data before legacy migration", { ...check, code: check.exitCode });
        const present = check.stdout.trim() === "present";
        if (!present) {
          const archive = await makeTar([{ path: "app.db", mode: 0o660, data: sqliteBytes }]);
          await client.writeTarBytes(helper.id, RENDER_DATA_DIR, archive, signal);
        }
        const digest = await client.execCommand(helper.id, `sha256sum ${RENDER_DATA_DIR}/app.db`, signal);
        if (digest.exitCode !== 0) throw execFailure("Verify migrated database", { ...digest, code: digest.exitCode });
        if (digest.stdout.split(" ")[0] !== createHash("sha256").update(sqliteBytes).digest("hex"))
          throw new Error(`Shared app.db for ${appId} differs from the restored database; keeping the legacy service`);
        return !present;
      } finally {
        await client
          .terminate(helper.id)
          .catch(reportFailureAs("Terminate Render migration helper", undefined, helper.id));
      }
    }

    for (const row of rows) {
      const appId = row.id;
      if (row.json.serviceId) await suspendService(row.json.serviceId);
      const sqliteBytes = await restoreSqlite(appId);
      let restored = false;
      if (sqliteBytes) {
        restored = await uploadDatabase(appId, sqliteBytes);
        if (restored) restoredDatabases++;
      } else if (!opts.allowEmpty) {
        const replicaPath = `s3://${opts.s3.bucket}/${opts.s3.prefix ?? ""}app-data/${appId}/litestream`;
        throw new Error(
          `No Litestream SQLite replica found for ${appId} at ${replicaPath}; refusing to delete legacy service ${row.json.serviceId ?? "(none)"}. Verify S3_BUCKET, AWS_ENDPOINT_URL_S3, S3_PREFIX, and MinIO credentials, or pass --allow-empty if this app has no SQLite database.`,
        );
      }
      await deleteLegacyResources(row.json.serviceId, row.json.environmentId);
      await pool.query(
        `WITH cleaned AS (
           UPDATE render_deploy_bodies
              SET json = json - ARRAY['appRegion', 'serviceId', 'environmentId', 'pending', 'host', 'liveVersion']
            WHERE tenant_id = $1 AND id = $2
           RETURNING tenant_id
         )
         UPDATE durable_map_versions SET v = v + 1
          WHERE tbl = 'render_deploy_bodies' AND tenant_id IN (SELECT tenant_id FROM cleaned)`,
        [row.tenant_id, appId],
      );
      migrated++;
      log(`[migrated] ${appId} (restoredDb=${restored ? "yes" : "no"})`);
    }
    return { scanned: rows.length, migrated, restoredDatabases };
  } finally {
    await pool.end().catch(reportFailureAs("Close Render migration database pool", undefined));
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      "allow-empty": { type: "boolean", default: false },
      app: { type: "string" },
      "litestream-bin": { type: "string", default: "litestream" },
    },
  });
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const apiKey = process.env.RENDER_API_KEY?.trim();
  const workspaceId = process.env.RENDER_WORKSPACE_ID?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!apiKey) throw new Error("RENDER_API_KEY is required");
  if (!workspaceId) throw new Error("RENDER_WORKSPACE_ID is required");
  const s3Bucket = process.env.S3_BUCKET?.trim();
  const s3Endpoint = process.env.AWS_ENDPOINT_URL_S3?.trim();
  if (values.apply) {
    if (!s3Bucket) throw new Error("S3_BUCKET is required with --apply");
    if (!s3Endpoint) throw new Error("AWS_ENDPOINT_URL_S3 is required with --apply");
    if (!process.env.AWS_ACCESS_KEY_ID?.trim()) throw new Error("AWS_ACCESS_KEY_ID is required with --apply");
    if (!process.env.AWS_SECRET_ACCESS_KEY?.trim()) throw new Error("AWS_SECRET_ACCESS_KEY is required with --apply");
  }
  const result = await migrateLegacyRenderApps({
    databaseUrl,
    apiKey,
    workspaceId,
    apply: values.apply,
    allowEmpty: values["allow-empty"],
    ...(values.app ? { appId: values.app } : {}),
    ...(s3Bucket && s3Endpoint
      ? {
          s3: {
            bucket: s3Bucket,
            endpoint: s3Endpoint,
            ...(process.env.S3_REGION?.trim() ? { region: process.env.S3_REGION.trim() } : {}),
            ...(process.env.S3_PREFIX?.trim() ? { prefix: process.env.S3_PREFIX.trim() } : {}),
          },
        }
      : {}),
    litestreamBin: values["litestream-bin"],
  });
  console.log(JSON.stringify(result));
}

function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  await main();
}
