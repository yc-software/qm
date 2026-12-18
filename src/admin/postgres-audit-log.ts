import { createPgPool } from "../persistence/pg-pool.ts";
import type { ScopeId } from "../types.ts";
import type { AuditEvent, AuditLog } from "../audit/audit-log.ts";
import type { Tenant } from "../tenants/context.ts";
import { reportFailureAs } from "../util/errors.ts";
import { likeContains } from "../persistence/like.ts";

function rowToEvent(r: Record<string, unknown>): AuditEvent {
  return {
    at: Number(r.at),
    principalId: String(r.principal_id),
    action: String(r.action),
    resource: String(r.resource),
    scopeLabel: r.scope_label as ScopeId,
    ...(r.status == null ? {} : { status: String(r.status) }),
    ...(r.detail == null ? {} : { detail: String(r.detail) }),
    ...(r.impersonated_by == null ? {} : { impersonatedBy: String(r.impersonated_by) }),
  };
}

const COLS = "at, principal_id, action, resource, scope_label, status, detail, impersonated_by";
const MAX = 50000;
const COMPACT_KEY_BYTES = 2000;
const PROBE_ROWS = 100;
const PROBED_KEYS = 20;
const KEY_BYTES = "octet_length(action) + octet_length(resource)";
const COMPACT = `${KEY_BYTES} <= ${COMPACT_KEY_BYTES}`;

export function createPostgresAuditLog(connectionString: string): AuditLog {
  const pg = createPgPool(connectionString);

  const pendingWrites = new Set<Promise<void>>();
  const writeBatch = (tenant: Tenant, events: readonly AuditEvent[]) => {
    if (!events.length) return;
    const write = pg
      .forTenant(tenant)
      .q(
        `INSERT INTO audit_log(${COLS}, tenant_id)
         SELECT at, principal_id, action, resource, scope_label, status, detail, impersonated_by, $9
         FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
           AS t(at, principal_id, action, resource, scope_label, status, detail, impersonated_by)`,
        [
          events.map((e) => e.at),
          events.map((e) => e.principalId),
          events.map((e) => e.action),
          events.map((e) => e.resource),
          events.map((e) => e.scopeLabel),
          events.map((e) => e.status ?? null),
          events.map((e) => e.detail ?? null),
          events.map((e) => e.impersonatedBy ?? null),
          tenant.id,
        ],
      )
      .then(() => undefined)
      .catch(reportFailureAs("audit: persist event", undefined));
    pendingWrites.add(write);
    void write.finally(() => pendingWrites.delete(write));
  };
  const log: AuditLog = {
    record(tenant, e) {
      writeBatch(tenant, [e]);
    },
    recordMany(tenant, events) {
      writeBatch(tenant, events);
    },
    async recordOnce(tenant, key, e) {
      await pg.forTenant(tenant).q(
        `INSERT INTO audit_log(${COLS}, idempotency_key, tenant_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          e.at,
          e.principalId,
          e.action,
          e.resource,
          e.scopeLabel,
          e.status ?? null,
          e.detail ?? null,
          e.impersonatedBy ?? null,
          key,
          tenant.id,
        ],
      );
    },
    async events(tenant) {
      await Promise.allSettled(pendingWrites);
      const rows = await pg
        .forTenant(tenant)
        .q(`SELECT ${COLS} FROM audit_log WHERE tenant_id = $1 ORDER BY at DESC, id DESC LIMIT $2`, [tenant.id, MAX]);
      return rows.map(rowToEvent).reverse();
    },
    async tail(tenant, { limit, scopeLabel, action, since, resourceContains, principalId }) {
      await Promise.allSettled(pendingWrites);
      if (Array.isArray(action) && action.length !== 1) {
        const batches = await Promise.all(
          action.map((a) => log.tail(tenant, { limit, scopeLabel, action: a, since, resourceContains, principalId })),
        );
        return batches
          .flat()
          .sort((a, b) => b.at - a.at)
          .slice(0, limit);
      }
      const only = typeof action === "string" ? action : action?.[0];
      const db = pg.forTenant(tenant);
      const order = "ORDER BY at DESC, id DESC";
      const filter = (params: unknown[]) => {
        const bind = (value: unknown) => `$${params.push(value)}`;
        return [
          `tenant_id = ${bind(tenant.id)}`,
          ...(only === undefined ? [] : [`action = ${bind(only)}`]),
          ...(since === undefined ? [] : [`at >= ${bind(since)}`]),
          ...(scopeLabel === undefined ? [] : [`scope_label = ${bind(scopeLabel)}`]),
          ...(principalId === undefined ? [] : [`principal_id = ${bind(principalId)}`]),
        ].join(" AND ");
      };
      const select = async (extra: (params: unknown[]) => string = () => "TRUE") => {
        const params: unknown[] = [];
        const where = `${filter(params)} AND ${extra(params)}`;
        return db.q(`SELECT ${COLS} FROM audit_log WHERE ${where} ${order} LIMIT $${params.push(limit)}`, params);
      };
      const like = (params: unknown[]) => `resource LIKE $${params.push(likeContains(resourceContains!))} ESCAPE '\\'`;
      if (resourceContains === undefined) return (await select()).map(rowToEvent);
      if (only === undefined) return (await select(like)).map(rowToEvent);
      return db.transaction(
        async (client) => {
          const run = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows;
          const lookup: unknown[] = [tenant.id, only];
          const found = (
            await run(
              `SELECT DISTINCT resource FROM audit_resources WHERE tenant_id = $1 AND action = $2 AND ${like(lookup)} LIMIT $${lookup.push(PROBED_KEYS + 1)}`,
              lookup,
            )
          ).map((r) => r.resource as string);
          if (found.length > PROBED_KEYS) {
            const params: unknown[] = [];
            const where = `${filter(params)} AND ${like(params)}`;
            return (
              await run(`SELECT ${COLS} FROM audit_log WHERE ${where} ${order} LIMIT $${params.push(limit)}`, params)
            ).map(rowToEvent);
          }
          if (!found.length) return [];
          const short = found.filter((key) => Buffer.byteLength(only) + Buffer.byteLength(key) <= COMPACT_KEY_BYTES);
          const long = found.filter((key) => Buffer.byteLength(only) + Buffer.byteLength(key) > COMPACT_KEY_BYTES);
          if (!long.length && scopeLabel === undefined && principalId === undefined) {
            const newest = async (n: number) => {
              const params: unknown[] = [];
              const where = `${filter(params)} AND resource = k.key AND ${COMPACT}`;
              const page = `$${params.push(n)}`;
              const [row] = await run(
                `SELECT count(*) AS n, max(at) AS hi, min(at) AS lo FROM (
                   SELECT top.* FROM unnest($${params.push(short)}::text[]) k(key) CROSS JOIN LATERAL (
                     SELECT at, id FROM audit_log WHERE ${where} ${order} LIMIT ${page}
                   ) top ${order} LIMIT ${page}
                 ) top`,
                params,
              );
              return { n: Number(row!.n), hi: Number(row!.hi), lo: Number(row!.lo) };
            };
            const from = async (at: number) => {
              await client.query(
                "SAVEPOINT audit_scan; SET LOCAL enable_indexscan = off; SELECT set_config('effective_io_concurrency', greatest(current_setting('effective_io_concurrency')::int, 16)::text, true)",
              );
              const params: unknown[] = [];
              const where = `${filter(params)} AND resource = ANY($${params.push(short)}::text[]) AND ${COMPACT}
                AND at >= $${params.push(at)}`;
              const rows = await run(
                `SELECT ${COLS} FROM audit_log WHERE ${where} ${order} LIMIT $${params.push(limit)}`,
                params,
              );
              await client.query("ROLLBACK TO SAVEPOINT audit_scan; RELEASE SAVEPOINT audit_scan");
              return rows.map(rowToEvent);
            };
            const probe = Math.min(limit, PROBE_ROWS);
            const sample = await newest(probe);
            if (!sample.n) return [];
            if (sample.n < probe || probe === limit) return from(sample.lo);
            const guess = await from(sample.hi - (sample.hi - sample.lo) * 2 * Math.ceil(limit / probe));
            if (guess.length >= limit) return guess;
            return from((await newest(limit)).lo);
          }
          const params: unknown[] = [];
          const where = filter(params);
          const page = `$${params.push(limit)}`;
          const rows = await run(
            `SELECT ${COLS} FROM (
               SELECT events.* FROM unnest($${params.push(short)}::text[]) k(key) CROSS JOIN LATERAL (
                 SELECT ${COLS}, id FROM audit_log WHERE ${where} AND resource = k.key AND ${COMPACT} ${order} LIMIT ${page}
               ) events
               UNION ALL
               SELECT events.* FROM unnest($${params.push(long)}::text[]) k(key) CROSS JOIN LATERAL (
                 SELECT ${COLS}, id FROM audit_log WHERE ${where} AND md5(resource) = md5(k.key) AND resource = k.key
                   AND ${KEY_BYTES} > ${COMPACT_KEY_BYTES} ${order} LIMIT ${page}
               ) events
             ) events ${order} LIMIT ${page}`,
            params,
          );
          return rows.map(rowToEvent);
        },
        { readOnlySnapshot: true },
      );
    },
  };
  return log;
}
