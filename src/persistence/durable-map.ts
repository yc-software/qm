import { randomUUID } from "node:crypto";
import { perTenant } from "../tenants/cache.ts";
import { createPgPool, withPgTransaction, type PgPool, type PoolClient } from "./pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { jsonbStringify } from "../util/text.ts";
import { claimRows, type ClaimedRow } from "../tenants/claim.ts";

interface FoldMatch<T> {
  field: Extract<keyof T, string>;
  anyOfFold: readonly string[];
  orAbsent?: boolean;
  and?: FoldMatch<T>;
}

export interface DurableMapSelect<T, K extends Extract<keyof T, string>> {
  omit?: readonly K[];
  pickNested?: Partial<Record<Extract<keyof T, string>, readonly string[]>>;
  where?: FoldMatch<T>;
  limit?: number;
  afterId?: string;
}

export interface DurableMap<T> {
  all(): Promise<T[]>;
  entries(): Promise<Array<[string, T]>>;
  select<K extends Extract<keyof T, string> = never>(query: DurableMapSelect<T, K>): Promise<Array<Omit<T, K>>>;
  selectEntries<K extends Extract<keyof T, string> = never>(
    query: DurableMapSelect<T, K>,
  ): Promise<Array<[string, Omit<T, K>]>>;
  get(id: string): Promise<T | null>;
  getMany(ids: readonly string[]): Promise<T[]>;
  put(id: string, value: T): Promise<void>;
  putIfAbsent(id: string, value: T): Promise<T>;
  insertIfAbsent(id: string, value: T): Promise<boolean>;
  merge(id: string, patch: Partial<T>): Promise<T | null>;
  update(id: string, fn: (value: T) => T): Promise<T | null>;
  mutateMany(
    updates: readonly { id: string; apply: (value: T | null) => T | null }[],
    client?: PoolClient,
  ): Promise<T[]>;
  deleteIf(id: string, predicate: (value: T) => boolean, client?: PoolClient): Promise<boolean>;
  delete(id: string): Promise<void>;
  deleteMany(ids: readonly string[], predicate?: (value: T) => boolean): Promise<void>;
  take(id: string): Promise<T | null>;
  claimIds(): Promise<ClaimedRow[]>;
  claimTenants(): Promise<ClaimedRow[]>;
  deleteBefore(field: Extract<keyof T, string>, cutoff: number): Promise<void>;
  claimTenantsWhere(field: Extract<keyof T, string>, value: string): Promise<ClaimedRow[]>;
  version(): Promise<string>;
  transaction<R>(tenant: Tenant, fn: (client: PoolClient) => Promise<R>): Promise<R>;
}

const VERSIONS_TABLE = "durable_map_versions";

function claimTenantsWhereName(table: string, field: string): string {
  return `claim_${table}_tenants_by_${field.toLowerCase()}`;
}

function assertTableName(table: string): void {
  if (!/^[a-z_][a-z0-9_]*$/i.test(table)) throw new Error(`invalid table name: ${table}`);
}

export function createPostgresMap<T>(
  pg: PgPool,
  table: string,
  indexedFields: readonly Extract<keyof T, string>[] = [],
  {
    tenanted = true,
    versioned = true,
    foldColumns = {},
  }: {
    tenanted?: boolean;
    versioned?: boolean;
    foldColumns?: Partial<Record<Extract<keyof T, string>, string>>;
  } = {},
): DurableMap<T> {
  assertTableName(table);
  Object.values<string | undefined>(foldColumns).forEach((column) => assertTableName(column ?? ""));
  const key = tenanted ? "tenant_id, id" : "id";
  const trackVersion = tenanted && versioned;
  const bumpSql = `INSERT INTO ${VERSIONS_TABLE} (tbl, v) VALUES ('${table}', 1)
     ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = ${VERSIONS_TABLE}.v + 1`;
  async function withBump<R>(fn: (client: PoolClient) => Promise<R>, joined?: PoolClient): Promise<R> {
    const bumped = async (client: PoolClient) => {
      if (trackVersion) await client.query(bumpSql);
      return fn(client);
    };
    return joined ? bumped(joined) : withPgTransaction(await pg.pool(), bumped);
  }
  const CACHE_MAX_AGE_MS = 15_000;
  const caches = perTenant<{ last?: { v: string; fetchedAt: number; entries: Array<[string, T]> } }>(() => ({}));
  async function version(): Promise<string> {
    if (!trackVersion) return randomUUID();
    const vRows = await pg.q(`SELECT v FROM ${VERSIONS_TABLE} WHERE tbl = '${table}'`);
    return vRows.length ? String(vRows[0]!.v) : "";
  }
  async function snapshot(): Promise<Array<[string, T]>> {
    if (!trackVersion) {
      const rows = await pg.q(`SELECT id, json FROM ${table} ORDER BY id`);
      return rows.map((row) => [row.id as string, row.json as T]);
    }
    const v = await version();
    const cache = caches();
    if (!cache.last || cache.last.v !== v || Date.now() - cache.last.fetchedAt > CACHE_MAX_AGE_MS) {
      const rows = await pg.q(`SELECT id, json FROM ${table} ORDER BY id`);
      cache.last = { v, fetchedAt: Date.now(), entries: rows.map((row) => [row.id as string, row.json as T]) };
    }
    return structuredClone(cache.last.entries);
  }
  async function selectRows<K extends Extract<keyof T, string>>(
    query: DurableMapSelect<T, K>,
  ): Promise<Array<[string, Omit<T, K>]>> {
    const params: unknown[] = [[...(query.omit ?? [])]];
    let projection = "json";
    for (const [field, keys] of Object.entries(query.pickNested ?? {})) {
      params.push(field, keys);
      const fieldParam = `$${params.length - 1}`;
      const keysParam = `$${params.length}`;
      const nested = `CASE WHEN jsonb_typeof(json->${fieldParam}) = 'object' THEN
          COALESCE((SELECT jsonb_object_agg(key, value) FROM jsonb_each(json->${fieldParam})
            WHERE key = ANY(${keysParam}::text[])), '{}'::jsonb) ELSE json->${fieldParam} END`;
      projection = `(${projection} || CASE WHEN json ? ${fieldParam} THEN
          jsonb_build_object(${fieldParam}::text, ${nested}) ELSE '{}'::jsonb END)`;
    }
    let sql = `SELECT id, ${projection} - $1::text[] AS json FROM ${table}`;
    const conditions: string[] = [];
    for (let match = query.where; match; match = match.and) {
      const { field, anyOfFold, orAbsent } = match;
      if (!/^[a-z_][a-z0-9_]*$/i.test(field)) throw new Error(`invalid select field: ${field}`);
      const foldColumn = foldColumns[field];
      params.push(anyOfFold.map((v) => v.toLowerCase()));
      const absent = orAbsent ? ` UNION SELECT id FROM ${table} WHERE NOT json ? '${field}'` : "";
      conditions.push(
        foldColumn
          ? `(${foldColumn} = ANY($${params.length}::text[]) OR ${foldColumn} IS NULL)`
          : `id IN (
          SELECT id FROM ${table} WHERE lower(json->>'${field}') = ANY($${params.length}::text[])
          UNION
          SELECT id FROM ${table} WHERE json->>'${field}' ~ '[^\\x01-\\x7f]'${absent})`,
      );
    }
    if (query.afterId !== undefined) {
      params.push(query.afterId);
      conditions.push(`id > $${params.length}`);
    }
    if (conditions.length) sql += ` WHERE ${conditions.join(" AND ")}`;
    sql += " ORDER BY id";
    if (query.limit !== undefined) {
      params.push(query.limit);
      sql += ` LIMIT $${params.length}`;
    }
    const rows = await pg.q(sql, params);
    return rows.map((row) => [row.id as string, row.json as Omit<T, K>]);
  }
  async function deleteMany(ids: readonly string[], predicate?: (value: T) => boolean): Promise<void> {
    if (!ids.length) return;
    await withBump(async (client) => {
      const result = await client.query(
        `DELETE FROM ${table} WHERE id = ANY($1::text[])${predicate ? " RETURNING json" : ""}`,
        [ids],
      );
      if (predicate && !result.rows.every((row) => predicate(row.json as T)))
        throw new Error(`Conditional delete rejected for ${table}`);
    });
  }
  return {
    async all() {
      return (await snapshot()).map(([, value]) => value);
    },
    async entries() {
      return snapshot();
    },
    async select<K extends Extract<keyof T, string> = never>(query: DurableMapSelect<T, K>) {
      return (await selectRows(query)).map(([, value]) => value);
    },
    selectEntries: selectRows,
    async claimIds() {
      if (!tenanted) throw new Error(`${table} holds no tenant rows to claim`);
      return claimRows(pg, `claim_${table}`);
    },
    async claimTenants() {
      if (!tenanted) throw new Error(`${table} holds no tenant rows to claim`);
      return claimRows(pg, `claim_${table}_tenants`);
    },
    async deleteBefore(field, cutoff) {
      await withBump((client) =>
        client.query(`DELETE FROM ${table} WHERE (json->>$2)::double precision < $1`, [cutoff, field]),
      );
    },
    async claimTenantsWhere(field, value) {
      if (!indexedFields.includes(field)) throw new Error(`${table}.${field} is not an indexed field`);
      return claimRows(pg, claimTenantsWhereName(table, field), [value]);
    },
    version,
    async get(id) {
      const rows = await pg.q(`SELECT json FROM ${table} WHERE id = $1`, [id]);
      return rows.length ? (rows[0]!.json as T) : null;
    },
    async getMany(ids) {
      if (!ids.length) return [];
      return (await pg.q(`SELECT json FROM ${table} WHERE id = ANY($1::text[])`, [ids])).map((row) => row.json as T);
    },
    async put(id, value) {
      await withBump((client) =>
        client.query(
          `INSERT INTO ${table} (id, json) VALUES ($1, $2)
           ON CONFLICT (${key}) DO UPDATE SET json = EXCLUDED.json`,
          [id, jsonbStringify(value)],
        ),
      );
    },
    async putIfAbsent(id, value) {
      const res = await withBump((client) =>
        client.query(
          `INSERT INTO ${table} (id, json) VALUES ($1, $2)
           ON CONFLICT (${key}) DO UPDATE SET json = ${table}.json
           RETURNING json`,
          [id, jsonbStringify(value)],
        ),
      );
      return res.rows[0]!.json as T;
    },
    async insertIfAbsent(id, value) {
      const inserted = await withBump((client) =>
        client.query(
          `INSERT INTO ${table} (id, json) VALUES ($1, $2)
           ON CONFLICT (${key}) DO NOTHING`,
          [id, jsonbStringify(value)],
        ),
      );
      return (inserted.rowCount ?? 0) > 0;
    },
    async merge(id, patch) {
      const entries = Object.entries(patch);
      const removeKeys = entries.filter(([, v]) => v === undefined).map(([k]) => k);
      const set = Object.fromEntries(entries.filter(([, v]) => v !== undefined));
      const res = await withBump((client) =>
        client.query(`UPDATE ${table} SET json = (json - $2::text[]) || $3::jsonb WHERE id = $1 RETURNING json`, [
          id,
          removeKeys,
          jsonbStringify(set),
        ]),
      );
      return res.rows.length ? (res.rows[0]!.json as T) : null;
    },
    async update(id, fn) {
      return withBump(async (client) => {
        const current = await client.query(`SELECT json FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        if (!current.rows[0]) return null;
        const next = fn(current.rows[0].json as T);
        await client.query(`UPDATE ${table} SET json = $2 WHERE id = $1`, [id, jsonbStringify(next)]);
        return next;
      });
    },
    async mutateMany(updates, joined) {
      if (!updates.length) return [];
      return withBump(async (client) => {
        const rows = await client.query(
          `SELECT id, json FROM ${table} WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
          [updates.map(({ id }) => id)],
        );
        const current = new Map(rows.rows.map((row) => [row.id as string, row.json as T]));
        const pending = new Map<string, T>();
        const results: T[] = [];
        for (const { id, apply } of updates) {
          const next = apply(structuredClone(pending.get(id) ?? current.get(id) ?? null));
          if (next === null) continue;
          pending.set(id, next);
          results.push(next);
        }
        if (pending.size) {
          await client.query(
            `INSERT INTO ${table} (id, json) SELECT id, json FROM jsonb_to_recordset($1::jsonb) AS batch(id text, json jsonb)
             ON CONFLICT (${key}) DO UPDATE SET json = EXCLUDED.json`,
            [jsonbStringify([...pending].map(([id, json]) => ({ id, json })))],
          );
        }
        return results;
      }, joined);
    },
    async deleteIf(id, predicate, client) {
      return withBump(async (tx) => {
        const current = await tx.query(`SELECT json FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        if (!current.rows[0] || !predicate(current.rows[0].json as T)) return false;
        await tx.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
        return true;
      }, client);
    },
    async delete(id) {
      await deleteMany([id]);
    },
    deleteMany,
    async take(id) {
      const res = await withBump((client) => client.query(`DELETE FROM ${table} WHERE id = $1 RETURNING json`, [id]));
      return res.rows.length ? (res.rows[0]!.json as T) : null;
    },
    transaction: (tenant, fn) => pg.forTenant(tenant).transaction(fn),
  };
}

export interface PostgresArtifactMaps {
  map<T>(table: string, indexedFields?: readonly Extract<keyof T, string>[]): DurableMap<T>;
  pool: PgPool;
}

export function createPostgresMapFactory(connectionString: string): PostgresArtifactMaps {
  const pg = createPgPool(connectionString);
  return {
    map: <T>(table: string, indexedFields?: readonly Extract<keyof T, string>[]): DurableMap<T> =>
      createPostgresMap<T>(pg, table, indexedFields),
    pool: pg,
  };
}
