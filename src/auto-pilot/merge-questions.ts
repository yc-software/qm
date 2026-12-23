import { CHAT_INPUTS } from "../runs/postgres-run-signal-store.ts";
import type { ChatInput } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { USER_KINDS, type Item } from "../sessions/items.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { jsonbStringify } from "../util/text.ts";
import type { ReviewedTarget } from "./merge-gate.ts";
import { pullRef, reassessScope } from "./merge-context.ts";
import { createHash } from "node:crypto";

interface MergeQuestion extends ReviewedTarget {
  key: string;
  threadRef: string;
  actorId: string;
  disclosure?: string;
}

type QuestionSet = Pick<MergeQuestion, "key" | "actorId" | "threadRef" | "disclosure"> & {
  at: number;
  preflight: boolean;
  targets: Record<string, Pick<ReviewedTarget, "sha" | "from">>;
};

type RecordedQuestion = MergeQuestion & { at: number; set?: QuestionSet };

export function hasCandidates(q: Pick<RecordedQuestion, "set">) {
  return !!q.set && Object.keys(q.set.targets).length > 1;
}

export const mergeClaimKey = (id: string, q: Pick<RecordedQuestion, "owner" | "repo" | "number" | "set">) =>
  hasCandidates(q) ? `chat-merge:${id}` : `chat-merge:${id}:${pullRef(q)}`;

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  const resolving = new Map<string, Promise<Record<string, unknown>>>();
  async function matches(tenant: Tenant, question: MergeQuestion, repliedAt: number) {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT json @> ($3::jsonb - 'sha' - 'from') AS same_pr, json
       FROM idempotency WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, question.key, jsonbStringify(question)],
    );
    if (!row) return null;
    const saved = row.json as RecordedQuestion | QuestionSet;
    const conflict = "the merge question is ambiguous or belongs to a different PR or person";
    if (
      "ambiguous" in saved ||
      saved.actorId !== question.actorId ||
      saved.threadRef !== question.threadRef ||
      saved.key !== question.key
    )
      return conflict;
    let recorded: RecordedQuestion;
    if ("targets" in saved) {
      const revision = saved.targets[pullRef(question).toLowerCase()];
      if (!revision) return saved.disclosure !== undefined ? conflict : null;
      recorded = { ...question, sha: revision.sha, from: revision.from, at: saved.at, set: saved };
      if (saved.disclosure !== undefined) recorded.disclosure = saved.disclosure;
    } else {
      if (row.same_pr !== true) {
        if (
          question.key.startsWith("chat-pr-question:") &&
          !saved.disclosure &&
          pullRef(saved).toLowerCase() !== pullRef(question).toLowerCase()
        )
          return null;
        return conflict;
      }
      recorded = saved;
    }
    const { sha, at, disclosure } = recorded;
    if (
      typeof sha !== "string" ||
      typeof recorded.from !== "string" ||
      !Number.isSafeInteger(at) ||
      !(at <= repliedAt && repliedAt <= Date.now()) ||
      (disclosure !== undefined && typeof disclosure !== "string")
    )
      return "the question or reply has invalid evidence or timestamps";
    return recorded;
  }
  return {
    matches,
    async scope(
      tenant: Tenant,
      reply: Run,
      prior: string,
      chat: string,
      text: string,
      age: number,
      resolve: () => Promise<Record<string, unknown>>,
    ) {
      const evidence = JSON.stringify([reply.id, reply.request.actor.id, reply.sessionId, prior, chat, text]);
      const key = `chat-pr-scope:${createHash("sha256").update(evidence).digest("hex")}`;
      const flight = `${tenant.id}:${key}:${age}`;
      const existing = resolving.get(flight);
      if (existing) return existing;
      const lookup = async (): Promise<Record<string, unknown>> => {
        const db = pg.forTenant(tenant);
        const read = async () => {
          const [row] = await db.q(`SELECT json FROM idempotency WHERE tenant_id=$1 AND id=$2`, [tenant.id, key]);
          return row?.json as { verdict: Record<string, unknown> } | undefined;
        };
        const saved = await read();
        if (saved) return saved.verdict;
        const { consent, requests, reason } = await resolve();
        const verdict = { consent, requests, reason, age };
        const [inserted] = await db.q(
          `INSERT INTO idempotency (tenant_id,id,json) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id`,
          [tenant.id, key, jsonbStringify({ key, at: Date.now(), verdict })],
        );
        if (inserted) return verdict;
        return (await read())?.verdict ?? { consent: false, reason: "the recorded PR scope disappeared" };
      };
      const result = lookup()
        .then(async (original) => {
          const checked = await reassessScope(original, age, resolve);
          if (checked === original) return original;
          const { consent, requests, reason } = checked;
          const verdict = { consent, requests, reason, age };
          const [updated] = await pg
            .forTenant(tenant)
            .q(
              `UPDATE idempotency SET json=jsonb_set(json,'{verdict}',$3::jsonb) WHERE tenant_id=$1 AND id=$2 AND json->'verdict'=$4::jsonb RETURNING id`,
              [tenant.id, key, jsonbStringify(verdict), jsonbStringify(original)],
            );
          return updated ? verdict : { consent: false, reason: "the recorded PR scope changed during reassessment" };
        })
        .finally(() => resolving.delete(flight));
      resolving.set(flight, result);
      return result;
    },
    async claim(
      tenant: Tenant,
      question: RecordedQuestion,
      live: Run,
      reply: Run,
      inputs: ChatInput[],
      lastUserItem: Pick<Item, "sessionId" | "seq">,
      completed: Record<string, number> = {},
    ) {
      const key = mergeClaimKey(reply.id, question);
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
             AND q.json = $10::jsonb AND $11::bigint <= $6::bigint AND $6::bigint <= ms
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
          jsonbStringify(question.set ?? question),
          question.at,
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
    async record(tenant: Tenant, question: MergeQuestion, questionOnly = false): Promise<boolean> {
      const at = Date.now();
      const { key, actorId, threadRef, sha, from, disclosure } = question;
      const ref = pullRef(question).toLowerCase();
      const record = key.startsWith("chat-pr-question:")
        ? { key, actorId, threadRef, at, preflight: questionOnly, disclosure, targets: { [ref]: { sha, from } } }
        : { ...question, at };
      const [row] = await pg.forTenant(tenant).q(
        `INSERT INTO idempotency (tenant_id, id, json) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, id) DO UPDATE SET json = CASE
           WHEN idempotency.json @> '{"preflight":true}' AND NOT (idempotency.json ? 'disclosure')
             AND idempotency.json ? 'targets' AND idempotency.json @> (EXCLUDED.json - 'at' - 'targets')
           THEN idempotency.json || jsonb_build_object(
             'at', GREATEST(idempotency.json->'at', EXCLUDED.json->'at'),
             'targets', (EXCLUDED.json->'targets') || (idempotency.json->'targets'))
           ELSE idempotency.json || '{"ambiguous":true}'::jsonb END
         WHERE idempotency.tenant_id = $1 AND NOT (idempotency.json ? 'ambiguous')
           AND NOT (idempotency.json @> (EXCLUDED.json - 'at' - 'sha' - 'from' - 'targets')
             AND (NOT (EXCLUDED.json ? 'targets') OR (idempotency.json->'targets') ? $4))
         RETURNING NOT (json ? 'ambiguous') AS valid`,
        [tenant.id, key, jsonbStringify(record), ref],
      );
      if (row) return row.valid === true;
      const existing = await matches(tenant, question, at);
      return existing !== null && typeof existing !== "string";
    },
  };
}
