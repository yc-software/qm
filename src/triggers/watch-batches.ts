import type { WatchEvent } from "../connectors/watch-sources.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { hashId } from "../util/crypto.ts";

export const batchSize = 100;

export function watchBatches(pg: Pick<PgPool, "forTenant">, tenant: Tenant) {
  const { q } = pg.forTenant(tenant);
  return {
    async add(events: WatchEvent[]) {
      if (!events.length) return [];
      const rows = await q(
        `WITH added AS (
        INSERT INTO watch_messages (tenant_id,watch_id,id,refs)
        SELECT w.tenant_id,w.id,e.id,e.refs FROM jsonb_to_recordset($2) AS e(route text, id text, at bigint, refs jsonb, watch text)
        JOIN watchers w ON w.tenant_id=$1 AND w.json->>'route'=e.route AND w.json->>'enabled'='true'
          AND (w.id=e.watch OR (e.watch IS NULL AND e.at >= (w.json->>'createdAt')::bigint))
        ORDER BY w.id,e.id ON CONFLICT DO NOTHING RETURNING watch_id
      ) SELECT DISTINCT watch_id FROM added`,
        [tenant.id, JSON.stringify(events)],
      );
      return rows.map((r) => ({ tenantId: tenant.id, id: String(r.watch_id) }));
    },
    discard: (id: string) =>
      q(`DELETE FROM watch_messages WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL`, [tenant.id, id]),
    async drain(id: string, wake: (key: string, messages: object[]) => Promise<void>) {
      for (;;) {
        const rows = await q(
          `SELECT id,refs,claimed FROM watch_messages WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL ORDER BY claimed DESC,id LIMIT $3`,
          [tenant.id, id, batchSize],
        );
        if (!rows.length) return;
        const batch = rows.filter((row) => row.claimed === rows[0]!.claimed);
        const ids = batch.map((row) => String(row.id));
        const key = `webhook:watch-${id}:${hashId(ids, 32)}`;
        if (!batch[0]!.claimed)
          await q(`UPDATE watch_messages SET claimed=true WHERE tenant_id=$1 AND watch_id=$2 AND id=ANY($3)`, [
            tenant.id,
            id,
            ids,
          ]);
        await wake(
          key,
          batch.map((row) => row.refs as object),
        );
        await q(
          `UPDATE watch_messages SET run_key=$3, refs=NULL WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL AND claimed`,
          [tenant.id, id, key],
        );
        if (rows.length < batchSize && batch.length === rows.length) return;
      }
    },
  };
}
