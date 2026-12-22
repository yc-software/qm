import { watchReferences, type WatchSource } from "../connectors/watch-sources.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { hashId } from "../util/crypto.ts";
import { fittingEntryCount, MAX_SCREEN_CHARS } from "../security/security-posture.ts";

export function watchBatches(pg: Pick<PgPool, "forTenant">, tenant: Tenant) {
  const db = pg.forTenant(tenant);
  const { q } = db;
  const discard = (id: string, ids?: string[]) =>
    q(
      `DELETE FROM watch_receipts WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL AND ($3::text[] IS NULL OR id=ANY($3))`,
      [tenant.id, id, ids],
    );
  return {
    add: (watch: string, messages: { id: string; threadId: string }[]) =>
      q(
        `INSERT INTO watch_receipts (tenant_id,watch_id,id,thread_id)
         SELECT $1,$2,id,"threadId" FROM jsonb_to_recordset($3) AS m(id text,"threadId" text)
         ON CONFLICT DO NOTHING`,
        [tenant.id, watch, JSON.stringify(messages)],
      ),
    discard,
    async drain(
      id: string,
      source: WatchSource,
      context: object,
      wake: (key: string, payload: string) => Promise<void>,
    ) {
      const envelope = JSON.stringify({ ...context, messages: [] }).length;
      for (;;) {
        const rows = await q(
          `SELECT id,thread_id,claimed FROM watch_receipts WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL ORDER BY claimed DESC,id LIMIT $3`,
          [tenant.id, id, MAX_SCREEN_CHARS],
        );
        if (!rows.length) return;
        const refs = await watchReferences(db, source, rows);
        const sizes = refs.map((ref) => (ref ? JSON.stringify(ref).length + 1 : 0));
        for (let i = 0; i < rows.length;) {
          const count = rows[i]!.claimed
            ? rows.filter((row) => row.claimed).length
            : fittingEntryCount(sizes.slice(i), envelope);
          if (!count) throw new Error("Message reference exceeds the turn input budget");
          if (i && i + count === rows.length && rows.length === MAX_SCREEN_CHARS) break;
          const batch = rows.slice(i, i + count);
          const selected = refs.slice(i, i + count);
          const messages = selected.filter(Boolean);
          i += count;
          const missing = batch.filter((row, j) => !selected[j] && (!row.claimed || !messages.length));
          if (missing.length)
            await discard(
              id,
              missing.map((row) => String(row.id)),
            );
          if (!messages.length) continue;
          const ids = batch.filter((row, j) => row.claimed || selected[j]).map((row) => String(row.id));
          const key = `webhook:watch-${id}:${hashId(ids, 32)}`;
          if (!batch[0]!.claimed)
            await q(`UPDATE watch_receipts SET claimed=true WHERE tenant_id=$1 AND watch_id=$2 AND id=ANY($3)`, [
              tenant.id,
              id,
              ids,
            ]);
          await wake(key, JSON.stringify({ ...context, messages }));
          await q(
            `UPDATE watch_receipts SET run_key=$3, thread_id=NULL, claimed=false WHERE tenant_id=$1 AND watch_id=$2 AND run_key IS NULL AND claimed`,
            [tenant.id, id, key],
          );
        }
        if (rows.length < MAX_SCREEN_CHARS) return;
      }
    },
  };
}
