import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { APPROVAL_LIFETIME_MS } from "../types.ts";
import { jsonbStringify } from "../util/text.ts";
import type { MergeTarget } from "./merge-gate.ts";

interface MergeQuestion extends MergeTarget {
  key: string;
  threadRef: string;
  actorId: string;
}

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  async function matches(tenant: Tenant, question: MergeQuestion, repliedAt: number) {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT NOT (json ? 'ambiguous') AND json @> $3::jsonb AS same_target,
              (json->>'at')::bigint BETWEEN $4 AND $5 AS fresh, (json->>'at')::bigint < $4 AS expired
       FROM idempotency WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, question.key, jsonbStringify(question), Date.now() - APPROVAL_LIFETIME_MS, repliedAt],
    );
    if (!row) return null;
    if (row.same_target !== true) return false;
    return row.expired === true ? ("expired" as const) : row.fresh === true;
  }
  return {
    matches,
    async record(tenant: Tenant, question: MergeQuestion): Promise<boolean> {
      const at = Date.now();
      const [row] = await pg.forTenant(tenant).q(
        `INSERT INTO idempotency (tenant_id, id, json) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, id) DO UPDATE SET json = idempotency.json || '{"ambiguous":true}'::jsonb
         WHERE idempotency.tenant_id = $1 AND NOT (idempotency.json ? 'ambiguous')
           AND NOT (idempotency.json @> (EXCLUDED.json - 'at'))
         RETURNING NOT (json ? 'ambiguous') AS valid`,
        [tenant.id, question.key, jsonbStringify({ ...question, at })],
      );
      return row ? row.valid === true : (await matches(tenant, question, at)) === true;
    },
  };
}
