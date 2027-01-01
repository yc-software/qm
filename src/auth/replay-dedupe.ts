import { createPgPool, type PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";

const INSERT_CLAIM = `INSERT INTO source_auth_replay (event_id, expires_at)
  VALUES ($1, to_timestamp($2 / 1000.0))
  ON CONFLICT (event_id) DO NOTHING`;

export function createInvitationReceipts(pg: PgPool) {
  const key = (tenant: Tenant, jti: string) => `invite-accepted:${tenant.id}:${jti}`;
  return {
    async record(tenant: Tenant, jti: string, expiresAtMs: number) {
      const result = await pg.forTenant(tenant).query(INSERT_CLAIM, [key(tenant, jti), expiresAtMs]);
      return result.rowCount === 1;
    },
    async consume(tenant: Tenant, jti: string) {
      const result = await pg
        .forTenant(tenant)
        .query("DELETE FROM source_auth_replay WHERE event_id = $1 AND expires_at > now()", [key(tenant, jti)]);
      return result.rowCount === 1;
    },
  };
}

export interface ReplayDedupe {
  claim(eventId: string, expiresAtMs: number): Promise<boolean>;
}

const PRUNE_INTERVAL_MS = 60_000;

export function createPostgresReplayDedupe(connectionString: string): ReplayDedupe {
  const pg = createPgPool(connectionString);
  let nextPruneAt = Number.NEGATIVE_INFINITY;
  return {
    async claim(eventId, expiresAtMs) {
      const t = Date.now();
      if (t >= nextPruneAt) {
        nextPruneAt = t + PRUNE_INTERVAL_MS;
        await pg.query("DELETE FROM source_auth_replay WHERE expires_at < to_timestamp($1 / 1000.0)", [t]);
      }
      const res = await pg.query(INSERT_CLAIM, [eventId, expiresAtMs]);
      return res.rowCount === 1;
    },
  };
}
