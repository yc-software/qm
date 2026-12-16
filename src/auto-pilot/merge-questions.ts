import { CHAT_INPUTS } from "../runs/postgres-run-signal-store.ts";
import type { ChatInput } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { USER_KINDS, type Item } from "../sessions/items.ts";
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
    async claim(
      tenant: Tenant,
      question: MergeQuestion,
      live: Run,
      reply: Run,
      inputs: ChatInput[],
      lastUserItem: Pick<Item, "sessionId" | "seq">,
      completed: Record<string, number> = {},
    ) {
      const key = `chat-merge:${reply.id}:${question.owner}/${question.repo}#${question.number}`;
      const [row] = await pg.forTenant(tenant).q(
        `WITH current_inputs AS (${CHAT_INPUTS}),
         clock AS (SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS ms),
         checked AS (
           SELECT COALESCE(jsonb_agg(i),'[]'::jsonb) = $14::jsonb AND
             (SELECT MAX(seq) FROM items WHERE tenant_id=$1 AND session_id=$12 AND seq >= $13
              AND kind IN ${USER_KINDS} AND variant IS NULL) = $13 AS unchanged FROM current_inputs i
         ),
         eligible AS (
           SELECT ms FROM clock, runs r, idempotency q
           WHERE r.tenant_id=$1 AND q.tenant_id=$1 AND r.id=$7 AND r.status='running'
             AND r.lease_token=$8 AND r.lease_expires_at>ms AND q.id=$9 AND NOT (q.json ? 'ambiguous')
             AND q.json @> $10::jsonb AND (q.json->>'at')::bigint BETWEEN ms-$11::bigint AND $6::bigint
         ), claimed AS (
           INSERT INTO idempotency(tenant_id,id,json)
           SELECT $1,$5,jsonb_build_object('key',$5::text,'at',ms) FROM checked,eligible WHERE unchanged
           ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id
         ) SELECT unchanged, EXISTS(SELECT 1 FROM eligible) AS valid, EXISTS(SELECT 1 FROM claimed) AS claimed FROM checked`,
        [
          tenant.id,
          [reply.id, live.id],
          [reply.sessionId, live.sessionId],
          jsonbStringify(completed),
          key,
          reply.createdAt,
          live.id,
          live.leaseToken,
          question.key,
          jsonbStringify(question),
          APPROVAL_LIFETIME_MS,
          lastUserItem.sessionId,
          lastUserItem.seq,
          jsonbStringify(inputs),
        ],
      );
      if (row!.claimed === true) return "claimed";
      if (row!.valid !== true) return "expired";
      if (row!.unchanged == null) return "expired";
      return row!.unchanged === true ? "used" : "changed";
    },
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
