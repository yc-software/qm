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
const LISTED_KEYS = 5000;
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
          await client.query(
            "SELECT set_config('effective_io_concurrency', greatest(current_setting('effective_io_concurrency')::int, 16)::text, true) WHERE current_setting('effective_io_concurrency')::int > 0",
          );
          const lookup: unknown[] = [tenant.id, only];
          const found = (
            await run(
              `SELECT DISTINCT resource FROM audit_resources WHERE tenant_id = $1 AND action = $2 AND ${like(lookup)} LIMIT $${lookup.push(LISTED_KEYS + 1)}`,
              lookup,
            )
          ).map((r) => r.resource as string);
          const windowed = async (
            keys: (params: unknown[]) => string,
            top: (params: unknown[], page: string) => string,
          ) => {
            const newest = async (n: number) => {
              const params: unknown[] = [];
              const [row] = await run(
                `SELECT count(*) AS n, max(at) AS hi, min(at) AS lo FROM (${top(params, `$${params.push(n)}`)}) top`,
                params,
              );
              return { n: Number(row!.n), hi: Number(row!.hi), lo: Number(row!.lo) };
            };
            const from = async (at: number, below?: number, n = limit) => {
              await client.query("SAVEPOINT audit_scan; SET LOCAL enable_indexscan = off");
              const params: unknown[] = [];
              const where = `${filter(params)} AND ${keys(params)} AND at >= $${params.push(at)}${below === undefined ? "" : ` AND at < $${params.push(below)}`}`;
              const rows = await run(
                `SELECT ${COLS} FROM audit_log WHERE ${where} ${order} LIMIT $${params.push(n)}`,
                params,
              );
              await client.query("ROLLBACK TO SAVEPOINT audit_scan; RELEASE SAVEPOINT audit_scan");
              return rows.map(rowToEvent);
            };
            const probe = Math.min(limit, PROBE_ROWS);
            const sample = await newest(probe);
            if (!sample.n) return [];
            if (sample.n < probe || probe === limit) return from(sample.lo);
            const page: AuditEvent[] = [];
            for (let reach = 4, below: number | undefined; ; reach *= 8) {
              const at = sample.hi - (sample.hi - sample.lo) * reach;
              page.push(...(await from(at, below, limit - page.length)));
              if (page.length >= limit) return page;
              if (reach * probe > limit) break;
              below = at;
            }
            return from((await newest(limit)).lo);
          };
          const sparse = async () => {
            const sample = Array.from(
              { length: Math.min(found.length, PROBED_KEYS) },
              (_, i) => found[Math.floor((i * found.length) / Math.min(found.length, PROBED_KEYS))],
            );
            const [row] = await run(
              `SELECT count(*) AS n FROM unnest($3::text[]) k(key) CROSS JOIN LATERAL (
                SELECT FROM audit_log WHERE tenant_id = $1 AND action = $2 AND resource = k.key AND ${COMPACT} LIMIT 2
              ) top`,
              [tenant.id, only, sample],
            );
            return Number(row!.n) < sample.length * 1.5;
          };
          if (!found.length) return [];
          const scopeBytes = scopeLabel === undefined ? 0 : Buffer.byteLength(scopeLabel);
          const long = found.some(
            (key) => scopeBytes + Buffer.byteLength(only) + Buffer.byteLength(key) > COMPACT_KEY_BYTES,
          );
          const compact = scopeLabel === undefined ? COMPACT : `octet_length(scope_label) + ${COMPACT}`;
          const byKey =
            !long &&
            (found.length <= PROBED_KEYS ||
              (scopeLabel === undefined && found.length <= LISTED_KEYS && (await sparse())));
          if (!byKey) {
            const match = long
              ? like
              : (params: unknown[]) => `strpos(resource, $${params.push(resourceContains)}) > 0`;
            return windowed(match, (params, page) => {
              const where = `${filter(params)} AND ${match(params)}`;
              return `SELECT at, id FROM audit_log WHERE ${where} ${order} LIMIT ${page}`;
            });
          }
          return windowed(
            (params) => `resource = ANY($${params.push(found)}::text[]) AND ${compact}`,
            (params, page) => {
              const where = `${filter(params)} AND resource = k.key AND ${compact}`;
              return `SELECT top.* FROM unnest($${params.push(found)}::text[]) k(key) CROSS JOIN LATERAL (
                SELECT at, id FROM audit_log WHERE ${where} ${order} LIMIT ${page}
              ) top ${order} LIMIT ${page}`;
            },
          );
        },
        { readOnlySnapshot: true },
      );
    },
  };
  return log;
}
