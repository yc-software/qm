import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { ClientConfig, Pool, PoolClient, QueryResult } from "pg";
import { parseIntoClientConfig } from "pg-connection-string";
import { boundTenant, explicitTenantId, pinTenant, type Tenant } from "../tenants/context.ts";
import { createKeyedQueue, sleep, withAbort } from "../util/async.ts";
import { errMessage, reportFailure, swallow } from "../util/errors.ts";
import { tracePoolCheckout, untraced } from "../../plugins/chassis/src/error-reporting.ts";

export type { Pool, PoolClient };

export type Rows = Record<string, unknown>[];

interface PgPoolingConfig {
  databaseUrl?: string;
  poolUrl?: string;
  caCert?: string;
  queryMax?: number;
  sessionMax?: number;
  workers?: number;
  processes?: number;
}

let poolingConfig: PgPoolingConfig = {};

export function configurePgPooling(config: PgPoolingConfig): void {
  if (config.poolUrl && !config.databaseUrl) throw new Error("DATABASE_POOL_URL requires DATABASE_URL");
  poolingConfig = { ...config };
}

const migrationQueue = createKeyedQueue();
const connectionTimeoutMs = 10_000;

const sharedPools = new Map<string, { pool: Pool; sized: Promise<Pool>; users: number }>();

const unsizedMax = { query: 20, session: 64, migration: 1 };

export function connectionShare(server: { maxConnections: number; reserved: number }, processes: number): number {
  return Math.max(1, Math.floor((server.maxConnections - server.reserved) / Math.max(1, processes) / 2));
}

async function sizeFromServer(pool: Pool, kind: "query" | "session", processes: number): Promise<number> {
  const { rows } = await pool.query<{ max_connections: number; reserved: number }>(
    `SELECT current_setting('max_connections')::int AS max_connections,
            current_setting('superuser_reserved_connections')::int
              + coalesce(current_setting('reserved_connections', true)::int, 0) AS reserved`,
  );
  const server = { maxConnections: rows[0]!.max_connections, reserved: rows[0]!.reserved };
  const ceiling = kind === "query" ? 2 * (poolingConfig.workers ?? Infinity) : unsizedMax.session;
  return Math.min(ceiling, connectionShare(server, processes));
}

async function retainPool(connectionString: string, kind: "query" | "session" | "migration"): Promise<Pool> {
  const pg = (await import("pg")).default;
  const key = `${kind}:${connectionString}`;
  const existing = sharedPools.get(key);
  if (existing) {
    existing.users++;
    return existing.sized;
  }
  const viaPooler = kind === "query" && connectionString === poolingConfig.poolUrl;
  const fixed = { query: poolingConfig.queryMax, session: poolingConfig.sessionMax, migration: 1 }[kind];
  const connection = pgConnectionOptions(connectionString, viaPooler ? poolingConfig.caCert : undefined);
  const pool = guardedPool(
    new pg.Pool({
      ...connection,
      max: fixed ?? unsizedMax[kind],
      connectionTimeoutMillis: connectionTimeoutMs,
      allowExitOnIdle: true,
      pipeline: true,
    }),
  );
  traceCheckouts(pool);
  const sized =
    fixed === undefined && kind !== "migration" && !viaPooler
      ? sizeFromServer(pool, kind, poolingConfig.processes ?? 2).then(
          (max) => (pool.options.max = max),
          (error: unknown) =>
            console.warn(
              `[pg] ${kind} pool max stays ${pool.options.max}: reading max_connections failed:`,
              errMessage(error),
            ),
        )
      : Promise.resolve();
  const entry = { pool, sized: sized.then(() => pool), users: 1 };
  sharedPools.set(key, entry);
  return entry.sized;
}

function guardedPool(pool: Pool): Pool {
  pool.on("error", () => {});
  pool.on("connect", (client) => client.on("error", (error) => console.error("[pg] client error:", errMessage(error))));
  return pool;
}

function traceCheckouts(pool: Pool): void {
  const connect: () => Promise<PoolClient> = pool.connect.bind(pool);
  const checkout = (callback?: Parameters<Pool["connect"]>[0]): Promise<PoolClient> | undefined => {
    const checkedOut = tracePoolCheckout(connect);
    if (!callback) return checkedOut;
    void checkedOut.then(
      (client) => callback(undefined, client, (discard) => client.release(discard)),
      (error: Error) => callback(error, undefined, () => {}),
    );
    return undefined;
  };
  pool.connect = checkout as Pool["connect"];
}

async function releasePool(
  connectionString: string,
  pool: Pool,
  kind: "query" | "session" | "migration",
): Promise<void> {
  const key = `${kind}:${connectionString}`;
  const entry = sharedPools.get(key);
  if (!entry || entry.pool !== pool) return;
  if (--entry.users === 0) {
    sharedPools.delete(key);
    await pool.end();
  }
}

function pooledDatabaseUrl(connectionString: string): string {
  const pooled = poolingConfig.poolUrl;
  if (!pooled || connectionString !== poolingConfig.databaseUrl) return connectionString;
  const directUrl = new URL(connectionString);
  const pooledUrl = new URL(pooled);
  if (
    directUrl.username !== pooledUrl.username ||
    directUrl.password !== pooledUrl.password ||
    directUrl.pathname !== pooledUrl.pathname
  ) {
    throw new Error("DATABASE_POOL_URL must preserve the DATABASE_URL database and credentials");
  }
  return pooled;
}

export const PG_MIGRATIONS_TABLE = "qm_schema_migrations";

export interface PgMigration {
  id: string;
  statements: readonly string[];
  checksum: string;
  replaces?: readonly string[];
}

export interface PgQueryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TenantDb {
  q(text: string, params?: unknown[], options?: PgQueryOptions): Promise<Rows>;
  query(text: string, params?: unknown[], options?: PgQueryOptions): Promise<{ rows: Rows; rowCount: number }>;
  transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
}

export interface PgPool {
  pool(): Promise<Pool>;
  sessionPool(): Promise<Pool>;
  listen(channel: string, receive: (payload: string) => void, resync: () => void): Promise<() => Promise<void>>;
  q(text: string, params?: unknown[], options?: PgQueryOptions): Promise<Rows>;
  query(text: string, params?: unknown[], options?: PgQueryOptions): Promise<{ rows: Rows; rowCount: number }>;
  forTenant(tenant: Tenant): TenantDb;
  close(): Promise<void>;
}

type PgSetting = readonly [name: string, value: string];

function tenantSettings(tenant: string | undefined): PgSetting[] {
  return tenant === undefined ? [] : [["qm.tenant_id", tenant]];
}

function querySettings(tenant: string | undefined, timeoutMs: number | undefined): PgSetting[] {
  if (timeoutMs === undefined) return tenantSettings(tenant);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error("Query timeout must be a positive finite number");
  return [...tenantSettings(tenant), ["statement_timeout", String(Math.round(timeoutMs))]];
}

function settingsQuery(settings: readonly PgSetting[]): { text: string; values: string[] } {
  const assignments = settings.map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`);
  return { text: `SELECT ${assignments.join(", ")}`, values: settings.flat() };
}

async function pipelinedTransaction(
  client: PoolClient,
  settings: readonly PgSetting[],
  text: string,
  values: unknown[],
  signal: AbortSignal | undefined,
): Promise<QueryResult> {
  const settled = await withAbort(() => {
    const statements = [
      untraced(() => client.query("BEGIN")),
      ...(settings.length ? [untraced(() => client.query(settingsQuery(settings)))] : []),
      client.query({ text, values }),
    ];
    return Promise.allSettled(signal ? statements : [...statements, untraced(() => client.query("COMMIT"))]);
  }, signal);
  if (signal) {
    signal.throwIfAborted();
    settled.push(...(await Promise.allSettled([untraced(() => client.query("COMMIT"))])));
  }
  const failed = settled.find((outcome) => outcome.status === "rejected");
  if (failed) throw failed.reason;
  const status = client.getTransactionStatus();
  if (status !== "I") throw new Error(`pg-pool: pipelined query left its connection in transaction status ${status}`);
  return (settled[settings.length ? 2 : 1] as PromiseFulfilledResult<QueryResult>).value;
}

type CancelConnection = EventEmitter & {
  stream: Socket;
  connect(...target: [string] | [number, string]): void;
  cancel(processID: number, secretKey: number): void;
};

function cancelThenClose(pg: typeof import("pg").default, client: PoolClient): void {
  const { processID, secretKey, connection } = client as PoolClient & { processID: number; secretKey: number };
  const stream = connection.stream as Socket;
  const cancel = new pg.Connection() as unknown as CancelConnection;
  cancel.on("connect", () => cancel.cancel(processID, secretKey));
  cancel.on("error", (error) => swallow("pg-pool: cancel request", error));
  cancel.once("end", () => stream.destroy());
  cancel.stream.setTimeout(connectionTimeoutMs, () =>
    cancel.stream.destroy(new Error(`cancel request got no reply within ${connectionTimeoutMs}ms`)),
  );
  if (client.host.startsWith("/")) cancel.connect(`${client.host}/.s.PGSQL.${client.port}`);
  else cancel.connect(client.port, stream.remoteAddress ?? client.host);
}

async function rollbackOrReport(client: PoolClient, context: string): Promise<Error | undefined> {
  try {
    await untraced(() => client.query("ROLLBACK"));
    return undefined;
  } catch (error) {
    swallow(context, error);
    return error instanceof Error ? error : new Error(String(error));
  }
}

interface ActiveTransaction {
  pool: Pool;
  client: PoolClient;
  tenant: string | undefined;
  active: boolean;
  savepointSeq: number;
  afterCommit: Array<() => void>;
  tail: Promise<unknown>;
}

const activeTransaction = new AsyncLocalStorage<ActiveTransaction>();

export function inPgTransaction(): boolean {
  return Boolean(activeTransaction.getStore()?.active);
}

export function afterPgCommit(fn: () => void): void {
  const current = activeTransaction.getStore();
  if (current?.active) current.afterCommit.push(fn);
  else fn();
}

function joinOrRunPgTransaction<T>(
  pool: Pool,
  tenant: string | undefined,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const active = activeTransaction.getStore();
  if (active?.active && active.pool === pool && active.tenant === tenant) {
    return runNestedPgTransaction(active, fn);
  }
  return pinTenant(tenant, () => runPgTransaction(pool, tenant, fn));
}

export function withPgTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return joinOrRunPgTransaction(pool, boundTenant(), fn);
}

async function runNestedPgTransaction<T>(
  active: ActiveTransaction,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const savepoint = `qm_sp_${++active.savepointSeq}`;
  const mark = active.afterCommit.length;
  await untraced(() => active.client.query(`SAVEPOINT ${savepoint}`));
  try {
    const result = await fn(active.client);
    await untraced(() => active.client.query(`RELEASE SAVEPOINT ${savepoint}`));
    return result;
  } catch (error) {
    active.afterCommit.length = mark;
    try {
      await untraced(() => active.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`));
      await untraced(() => active.client.query(`RELEASE SAVEPOINT ${savepoint}`));
    } catch (rollbackError) {
      swallow("pg-pool: rollback savepoint", rollbackError);
    }
    throw error;
  }
}

async function runPgTransaction<T>(
  pool: Pool,
  tenant: string | undefined,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let rollbackError: Error | undefined;
  const tx: ActiveTransaction = {
    pool,
    client,
    tenant,
    active: true,
    savepointSeq: 0,
    afterCommit: [],
    tail: Promise.resolve(),
  };
  let committed = false;
  try {
    const settings = tenantSettings(tenant);
    await untraced(() => client.query("BEGIN"));
    if (settings.length) await untraced(() => client.query(settingsQuery(settings)));
    const result = await activeTransaction.run(tx, () => fn(client));
    await untraced(() => client.query("COMMIT"));
    committed = true;
    return result;
  } catch (error) {
    rollbackError = await rollbackOrReport(client, "pg-pool: rollback transaction");
    throw error;
  } finally {
    tx.active = false;
    client.release(rollbackError);
    if (committed) {
      for (const hook of tx.afterCommit) {
        try {
          hook();
        } catch (error) {
          reportFailure("pg-pool: afterCommit hook", error);
        }
      }
    }
  }
}

export function concurrentIndexName(stmt: string): string | undefined {
  return /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_$]*)\s+ON\s/i.exec(
    stmt,
  )?.[1];
}

export function pgMigrationChecksum(statements: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(statements.map((statement) => statement.trim())))
    .digest("hex");
}

const SCHEMA_LOCK_POLL_MS = 50;

async function lockSchema(client: PoolClient, name: string): Promise<void> {
  for (;;) {
    const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [
      name,
    ]);
    if (result.rows[0]?.locked) return;
    await sleep(SCHEMA_LOCK_POLL_MS);
  }
}

function describePgError(error: unknown): string {
  const fields = error as { code?: unknown; detail?: unknown; hint?: unknown; routine?: unknown };
  return [
    errMessage(error),
    ...(["code", "detail", "hint", "routine"] as const)
      .filter((key) => typeof fields[key] === "string" && fields[key])
      .map((key) => `${key}: ${String(fields[key])}`),
  ].join("; ");
}

function unmigrated(migration: PgMigration): Error {
  const message = `misconfiguration: migration ${migration.id} has not been applied and this database login lacks migration authority; run migrations as the schema owner or the migration ledger owner with CREATE on the schema before starting`;
  console.error(`[pg-pool] ${message}`);
  return new Error(message);
}

export async function applyPgMigrations(pool: Pool, migrations: readonly PgMigration[]): Promise<void> {
  if (!migrations.length) return;
  const client = await pool.connect();
  let discard: Error | undefined;
  try {
    await lockSchema(client, "qm:schema-migrations");
    let owns: boolean | undefined;
    const mayMigrate = async (migration: PgMigration): Promise<void> => {
      owns ??=
        (
          await client.query<{ owns: boolean }>(
            `SELECT pg_has_role(current_user, n.nspowner, 'USAGE') OR (
               has_schema_privilege(current_user, n.oid, 'CREATE') AND (
                 ledger.oid IS NULL OR pg_has_role(current_user, ledger.relowner, 'USAGE')
               )
             ) AS owns
             FROM pg_namespace n
             LEFT JOIN pg_class ledger ON ledger.oid = to_regclass($1)
             WHERE n.nspname = current_schema()`,
            [PG_MIGRATIONS_TABLE],
          )
        ).rows[0]?.owns === true;
      if (!owns) throw unmigrated(migration);
    };
    const ledger = await client.query<{ present: boolean }>("SELECT to_regclass($1) IS NOT NULL AS present", [
      PG_MIGRATIONS_TABLE,
    ]);
    if (!ledger.rows[0]?.present) {
      await mayMigrate(migrations[0]!);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${PG_MIGRATIONS_TABLE}(
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      );
    }
    const known = new Map(
      (
        await client.query<{ id: string; checksum: string }>(`SELECT id, checksum FROM ${PG_MIGRATIONS_TABLE}`)
      ).rows.map((row) => [row.id, row.checksum]),
    );
    const recorded = async (id: string): Promise<string | undefined> => {
      if (!known.has(id)) {
        const row = await client.query<{ checksum: string }>(
          `SELECT checksum FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`,
          [id],
        );
        if (row.rows[0]) known.set(id, row.rows[0].checksum);
      }
      return known.get(id);
    };
    for (const migration of migrations) {
      const applied = await recorded(migration.id);
      if (applied !== undefined) {
        if (applied !== migration.checksum) {
          throw new Error(
            `pg-pool: migration ${migration.id} checksum mismatch (database=${applied}, source=${migration.checksum})`,
          );
        }
        continue;
      }
      await mayMigrate(migration);
      const present = migration.replaces
        ? new Set(
            (
              await client.query<{ id: string }>(`SELECT id FROM ${PG_MIGRATIONS_TABLE} WHERE id = ANY($1)`, [
                migration.replaces,
              ])
            ).rows.map((row) => row.id),
          )
        : new Set<string>();
      const replaced = present.size;
      if (replaced && replaced < migration.replaces!.length) {
        const missing = migration.replaces!.filter((id) => !present.has(id));
        throw new Error(
          `pg-pool: ${migration.id} replaces ${migration.replaces!.length} earlier migrations, but this database is missing ${missing.length} of them (${missing.join(", ")}); upgrade it with the last QM release that still shipped them first`,
        );
      }
      if (replaced) {
        await client.query(`INSERT INTO ${PG_MIGRATIONS_TABLE}(id, checksum) VALUES ($1, $2)`, [
          migration.id,
          migration.checksum,
        ]);
        continue;
      }
      if (migration.statements.some((statement) => concurrentIndexName(statement))) {
        if (!migration.statements.every((statement) => concurrentIndexName(statement))) {
          throw new Error(`pg-pool: concurrent index migration ${migration.id} must contain only concurrent indexes`);
        }
        for (const statement of migration.statements) {
          const name = concurrentIndexName(statement)!;
          const table =
            /\sON\s+(?:ONLY\s+)?([a-z_][a-z0-9_$]*(?:\.[a-z_][a-z0-9_$]*)?)\s*(?:USING\s+[a-z_]+\s*)?\(/i.exec(
              statement,
            )?.[1];
          if (!table) throw new Error(`pg-pool: unsupported concurrent index target in ${migration.id}`);
          const inspect = () =>
            client.query<{ indisvalid: boolean; indisready: boolean; same_table: boolean; qualified_name: string }>(
              `SELECT i.indisvalid, i.indisready, i.indrelid = t.oid AS same_table,
                    quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qualified_name
             FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
             JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = $2
             JOIN pg_index i ON i.indexrelid = c.oid WHERE t.oid = to_regclass($1)`,
              [table.toLowerCase(), name.toLowerCase()],
            );
          const existing = (await inspect()).rows[0];
          if (existing && !existing.same_table)
            throw new Error(`pg-pool: concurrent index ${name} belongs to a different table`);
          if (existing?.indisvalid === false) await client.query(`DROP INDEX CONCURRENTLY ${existing.qualified_name}`);
          await client.query(statement);
          const built = (await inspect()).rows[0];
          if (!built?.indisvalid || !built.indisready || !built.same_table) {
            throw new Error(`pg-pool: concurrent index ${name} is not ready and valid`);
          }
        }
        await client.query(`INSERT INTO ${PG_MIGRATIONS_TABLE}(id, checksum) VALUES ($1, $2)`, [
          migration.id,
          migration.checksum,
        ]);
        continue;
      }
      await untraced(() => client.query("BEGIN"));
      try {
        for (const statement of migration.statements) await client.query(statement);
        await client.query(`INSERT INTO ${PG_MIGRATIONS_TABLE}(id, checksum) VALUES ($1, $2)`, [
          migration.id,
          migration.checksum,
        ]);
        await untraced(() => client.query("COMMIT"));
      } catch (error) {
        console.error(`[pg-pool] migration ${migration.id} failed: ${describePgError(error)}`);
        discard = await rollbackOrReport(client, `pg-pool: rollback migration ${migration.id}`);
        throw error;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('qm:schema-migrations'))").catch((error: unknown) => {
      swallow("pg-pool: schema-migrations unlock", error);
      discard ??= error instanceof Error ? error : new Error(String(error));
    });
    client.release(discard);
  }
}

export function resolvePgCaTrust(opts: { cert?: string; certFile?: string }): { ssl?: { ca: string } } {
  if (opts.cert?.trim()) return { ssl: { ca: opts.cert } };
  if (opts.certFile?.trim()) {
    try {
      return { ssl: { ca: readFileSync(opts.certFile, "utf8") } };
    } catch (e) {
      throw new Error(`DATABASE_CA_CERT_FILE is set but unreadable (${opts.certFile}): ${errMessage(e)}`, {
        cause: e,
      });
    }
  }
  return {};
}

let installedCaTrust: { ssl?: { ca: string } } = {};

export function configurePgCaTrust(opts: { cert?: string; certFile?: string }): void {
  installedCaTrust = resolvePgCaTrust(opts);
}

export function pgConnectionOptions(connectionString: string, ca = installedCaTrust.ssl?.ca): ClientConfig {
  if (!ca) return { connectionString };
  const url = new URL(connectionString);
  url.searchParams.delete("ssl");
  url.searchParams.delete("sslrootcert");
  url.searchParams.set("sslmode", "verify-full");
  const config = parseIntoClientConfig(url.toString());
  return { ...config, ssl: { ...(typeof config.ssl === "object" ? config.ssl : {}), ca } };
}

const DB_DIR = new URL("../../db/", import.meta.url);

export function definePgMigration({ id, statements, replaces }: Omit<PgMigration, "checksum">): PgMigration {
  const normalized = statements.map((statement) => statement.trim()).filter(Boolean);
  return { id, statements: normalized, checksum: pgMigrationChecksum(normalized), ...(replaces ? { replaces } : {}) };
}

function sqlMigration(id: string, file: string, replaces?: string): PgMigration {
  return definePgMigration({
    id,
    statements: [readFileSync(new URL(file, DB_DIR), "utf8")],
    ...(replaces ? { replaces: readFileSync(new URL(replaces, DB_DIR), "utf8").split("\n").filter(Boolean) } : {}),
  });
}

export function dbMigrations({ vector = false } = {}): PgMigration[] {
  const files = readdirSync(new URL("migrations/", DB_DIR))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  return [
    { ...sqlMigration("schema", "schema.sql", "schema-replaces.txt"), checksum: "current" },
    ...files.map((name) => sqlMigration(`migrations/${name.slice(0, -4)}`, `migrations/${name}`)),
    ...(vector ? [sqlMigration("vector", "vector.sql", "vector-replaces.txt")] : []),
  ];
}

export async function pgvectorAvailable(connectionString: string): Promise<boolean> {
  const pool = await retainPool(connectionString, "migration");
  try {
    return (await pool.query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")).rowCount === 1;
  } finally {
    await releasePool(connectionString, pool, "migration");
  }
}

export function migrateDatabase(connectionString: string, { vector = false } = {}): Promise<void> {
  return migrationQueue(connectionString, async () => {
    const pool = await retainPool(connectionString, "migration");
    try {
      await applyPgMigrations(pool, dbMigrations({ vector }));
    } finally {
      await releasePool(connectionString, pool, "migration");
    }
  });
}

export function createPgPool(connectionString: string): PgPool {
  let sessionPoolP: Promise<Pool> | null = null;
  let queryPoolP: Promise<Pool> | null = null;
  let closed = false;
  const queryUrl = pooledDatabaseUrl(connectionString);
  async function pool(): Promise<Pool> {
    if (closed) throw new Error("Postgres store is closed");
    const instance = await (queryPoolP ??= retainPool(queryUrl, "query"));
    if (closed) throw new Error("Postgres store is closed");
    return instance;
  }
  async function sessionPool(): Promise<Pool> {
    if (closed) throw new Error("Postgres store is closed");
    const instance = await (sessionPoolP ??= retainPool(connectionString, "session"));
    if (closed) throw new Error("Postgres store is closed");
    return instance;
  }
  async function run(
    tenant: string | undefined,
    text: string,
    params: unknown[],
    { signal, timeoutMs }: PgQueryOptions,
  ): Promise<{ rows: Rows; rowCount: number }> {
    const settings = querySettings(tenant, timeoutMs);
    const p = await pool();
    const active = activeTransaction.getStore();
    if (active?.active && active.pool === p && active.tenant === tenant && timeoutMs === undefined) {
      signal?.throwIfAborted();
      const next = active.tail.then(() => active.client.query({ text, values: params }));
      active.tail = next.catch(() => undefined);
      const res = await withAbort(() => next, signal);
      return { rows: res.rows as Rows, rowCount: res.rowCount ?? 0 };
    }
    if (!signal && !settings.length) {
      const res = await p.query(text, params);
      return { rows: res.rows as Rows, rowCount: res.rowCount ?? 0 };
    }
    signal?.throwIfAborted();
    const connecting = p.connect();
    let client: PoolClient;
    try {
      client = await withAbort(() => connecting, signal);
    } catch (error) {
      void connecting.then(
        (late) => late.release(true),
        () => undefined,
      );
      throw error;
    }
    let discard: Error | undefined;
    try {
      const res = await pipelinedTransaction(client, settings, text, params, signal);
      return { rows: res.rows as Rows, rowCount: res.rowCount ?? 0 };
    } catch (error) {
      const aborted = signal?.aborted === true && error === signal.reason;
      const pg = (await import("pg")).default;
      if (aborted) cancelThenClose(pg, client);
      if (aborted || !(error instanceof pg.DatabaseError) || error.code === "57014")
        discard = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      client.release(discard);
    }
  }
  function query(text: string, params: unknown[] = [], options: PgQueryOptions = {}) {
    return run(boundTenant(), text, params, options);
  }
  async function q(text: string, params: unknown[] = [], options?: PgQueryOptions): Promise<Rows> {
    return (await query(text, params, options)).rows;
  }
  function forTenant(tenant: Tenant): TenantDb {
    const scoped = async (text: string, params: unknown[] = [], options: PgQueryOptions = {}) =>
      run(explicitTenantId(tenant), text, params, options);
    return {
      query: scoped,
      q: async (text, params, options) => (await scoped(text, params, options)).rows,
      async transaction(fn) {
        const id = explicitTenantId(tenant);
        const p = await pool();
        return joinOrRunPgTransaction(p, id, fn);
      },
    };
  }
  async function listen(
    channel: string,
    receive: (payload: string) => void,
    resync: () => void,
  ): Promise<() => Promise<void>> {
    if (closed) throw new Error("Postgres store is closed");
    const { subscribePostgresChannel } = await import("./postgres-listener.ts");
    return subscribePostgresChannel(connectionString, channel, receive, resync);
  }
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await Promise.all([
      queryPoolP?.then((instance) => releasePool(queryUrl, instance, "query")),
      sessionPoolP?.then((instance) => releasePool(connectionString, instance, "session")),
    ]);
  }
  return { pool, sessionPool, listen, q, query, forTenant, close };
}
