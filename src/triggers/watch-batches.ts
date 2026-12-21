import type { WatchEvent } from "../connectors/watch-sources.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { hashId } from "../util/crypto.ts";
import { fittingEntryCount, MAX_SCREEN_CHARS } from "../security/security-posture.ts";

export function watchBatches(pg: Pick<PgPool, "forTenant">, tenant: Tenant) {
  const { q } = pg.forTenant(tenant);
  return {
    async add(route: string, events: Pick<WatchEvent, "id" | "refs">[], watch?: string) {
      if (!events.length) return [];
      const rows = await q(
        `WITH added AS (
        INSERT INTO watch_messages (tenant_id,watch_id,id,refs)
        SELECT w.tenant_id,w.id,e.id,e.refs FROM watchers w CROSS JOIN jsonb_to_recordset($2) AS e(id text, at bigint, refs jsonb)
        WHERE w.tenant_id=$1 AND w.json->>'route'=$3 AND w.json->>'enabled'='true'
          AND (w.id=$4 OR ($4 IS NULL AND e.at >= (w.json->>'createdAt')::bigint))
        ORDER BY w.id,e.id ON CONFLICT DO NOTHING RETURNING watch_id
      ) SELECT DISTINCT watch_id FROM added`,
        [tenant.id, JSON.stringify(events), route, watch],
      );
      return rows.map((r) => ({ tenantId: tenant.id, id: String(r.watch_id) }));
    },
    discard: (id: string) =>
      q(`DELETE FROM watch_messages WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL`, [tenant.id, id]),
    async drain(id: string, context: object, wake: (key: string, payload: string) => Promise<void>) {
      const envelope = JSON.stringify({ ...context, messages: [] }).length;
      for (;;) {
        const rows = await q(
          `SELECT id,refs,claimed FROM watch_messages WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL ORDER BY claimed DESC,id LIMIT $3`,
          [tenant.id, id, MAX_SCREEN_CHARS],
        );
        const sizes = rows.map((row) => JSON.stringify(row.refs).length + 1);
        for (let i = 0; i < rows.length;) {
          const count = rows[i]!.claimed
            ? rows.filter((row) => row.claimed).length
            : fittingEntryCount(sizes.slice(i), envelope);
          if (!count) throw new Error("Message reference exceeds the turn input budget");
          const batch = rows.slice(i, i + count);
          i += count;
          const ids = batch.map((row) => String(row.id));
          const key = `webhook:watch-${id}:${hashId(ids, 32)}`;
          if (!batch[0]!.claimed)
            await q(`UPDATE watch_messages SET claimed=true WHERE tenant_id=$1 AND watch_id=$2 AND id=ANY($3)`, [
              tenant.id,
              id,
              ids,
            ]);
          await wake(key, JSON.stringify({ ...context, messages: batch.map((row) => row.refs) }));
          await q(
            `UPDATE watch_messages SET run_key=$3, refs=NULL WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL AND claimed`,
            [tenant.id, id, key],
          );
        }
        if (rows.length < MAX_SCREEN_CHARS) return;
      }
    },
  };
}
