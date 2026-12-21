import { hash } from "node:crypto";
import { createPgPool } from "../persistence/pg-pool.ts";
import type { ScopeId } from "../types.ts";
import type { AuditEvent, AuditLog } from "../audit/audit-log.ts";
import type { Tenant } from "../tenants/context.ts";
import { reportFailureAs } from "../util/errors.ts";
import { likeContains } from "../persistence/like.ts";
import { decryptSecret, deriveConnectorKey, encryptSecret } from "../connectors/connector-client-store.ts";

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

export const AUDIT_FILTERED_LIMIT = 2000;

export function createPostgresAuditLog(connectionString: string, cursorSecret?: string) {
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
      const params: unknown[] = [tenant.id];
      const conds: string[] = ["tenant_id = $1"];
      if (scopeLabel !== undefined) {
        params.push(scopeLabel);
        conds.push(`scope_label = $${params.length}`);
      }
      if (action !== undefined) {
        params.push(typeof action === "string" ? action : action[0]);
        conds.push(`action = $${params.length}`);
      }
      if (since !== undefined) {
        params.push(since);
        conds.push(`at >= $${params.length}`);
      }
      if (principalId !== undefined) {
        params.push(principalId);
        conds.push(`principal_id = $${params.length}`);
      }
      if (resourceContains !== undefined) {
        params.push(likeContains(resourceContains));
        conds.push(`resource LIKE $${params.length} ESCAPE '\\'`);
      }
      params.push(limit);
      const rows = await pg
        .forTenant(tenant)
        .q(
          `SELECT ${COLS} FROM audit_log WHERE ${conds.join(" AND ")} ORDER BY at DESC, id DESC LIMIT $${params.length}`,
          params,
        );
      return rows.map(rowToEvent);
    },
  };
  async function resourcePage(
    tenant: Tenant,
    resource: string,
    { scopeLabel, action, limit }: { scopeLabel?: ScopeId; action?: string; limit: number },
    cursor: string | null,
  ) {
    if (!cursorSecret) throw new Error("Missing audit cursor key");
    const query = hash("sha256", JSON.stringify([tenant.id, scopeLabel, action, resource]));
    const key = deriveConnectorKey(cursorSecret, `audit-cursor:${query}`);
    let before: string[] = [];
    if (cursor !== null) {
      if (!cursor.startsWith("v2:")) return null;
      try {
        before = decryptSecret(cursor, key).split("~");
      } catch {
        return null;
      }
    }
    await Promise.allSettled(pendingWrites);
    const pattern = likeContains(resource);
    const rows = await pg.forTenant(tenant).q(
      `SELECT * FROM (
         SELECT id, ${COLS}, row_number() OVER (ORDER BY at DESC, id DESC) AS pos
         FROM audit_log WHERE tenant_id = $1 AND ($2::text IS NULL OR scope_label = $2)
           AND ($3::bigint IS NULL OR (at, id) <= ($3, $4))
         ORDER BY at DESC, id DESC LIMIT $5
       ) page WHERE pos = $5 OR (($6::text IS NULL OR action = $6) AND resource LIKE $7 ESCAPE '\\')
       ORDER BY at DESC, id DESC LIMIT $8`,
      [tenant.id, scopeLabel, before[0], before[1], AUDIT_FILTERED_LIMIT + 1, action, pattern, limit + 1],
    );
    const next = rows.at(-1);
    const more = next && (rows.length > limit || Number(next.pos) > AUDIT_FILTERED_LIMIT);
    return {
      events: (more ? rows.slice(0, -1) : rows).map(rowToEvent),
      nextCursor: more ? encryptSecret(`${next.at}~${next.id}`, key) : undefined,
    };
  }
  return { ...log, resourcePage };
}
