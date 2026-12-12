import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeTarget } from "./merge-gate.ts";

export interface MergeQuestion extends MergeTarget {
  key: string;
  at: number;
  threadRef: string;
  actorId: string;
}

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  return {
    async get(tenant: Tenant, key: string): Promise<MergeQuestion | null> {
      const [row] = await pg
        .forTenant(tenant)
        .q("SELECT json FROM idempotency WHERE tenant_id = $1 AND id = $2", [tenant.id, key]);
      return row ? (row.json as MergeQuestion) : null;
    },
    async putIfAbsent(tenant: Tenant, question: MergeQuestion): Promise<MergeQuestion> {
      const [row] = await pg.forTenant(tenant).q(
        `INSERT INTO idempotency (tenant_id, id, json) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, id) DO UPDATE SET json = idempotency.json RETURNING json`,
        [tenant.id, question.key, JSON.stringify(question)],
      );
      return row!.json as MergeQuestion;
    },
  };
}
