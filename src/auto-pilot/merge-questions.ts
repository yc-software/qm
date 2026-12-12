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
  async function matches(tenant: Tenant, question: MergeQuestion, repliedAt: number): Promise<boolean | null> {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT json @> $3::jsonb AND (json->>'at')::bigint BETWEEN $4 AND $5 AS matches
       FROM idempotency WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, question.key, jsonbStringify(question), Date.now() - APPROVAL_LIFETIME_MS, repliedAt],
    );
    return row ? row.matches === true : null;
  }
  return {
    matches,
    async record(tenant: Tenant, question: MergeQuestion): Promise<boolean> {
      const at = Date.now();
      const result = await pg.forTenant(tenant).query(
        `INSERT INTO idempotency (tenant_id, id, json) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tenant.id, question.key, jsonbStringify({ ...question, at })],
      );
      return result.rowCount === 1 || (await matches(tenant, question, at)) === true;
    },
  };
}
