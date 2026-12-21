import { chatInputs } from "./chat-inputs.ts";
import { questionReceipt, singleSlackPost } from "./question-receipt.ts";
import { completedWatchReply, watchDeadline } from "./watch-submission.ts";
import type { ChatInput, ChatInputSelector } from "../runs/run-signal-store.ts";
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

export const mergeClaimKey = (id: string, q: Pick<MergeQuestion, "owner" | "repo" | "number">) =>
  `chat-merge:${id}:${pullRef(q)}`;

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  const resolving = new Map<string, Promise<Record<string, unknown>>>();
  async function matches(tenant: Tenant, question: MergeQuestion, repliedAt: number) {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT NOT (json ? 'ambiguous') AND json @> ($3::jsonb - 'sha' - 'from') AS same_pr, json
       FROM idempotency WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, question.key, jsonbStringify(question)],
    );
    if (!row) return null;
    const recorded = row.json as MergeQuestion & { at: number };
    if (row.same_pr !== true) {
      if (
        question.key.startsWith("chat-pr-question:") &&
        !("ambiguous" in recorded) &&
        !recorded.disclosure &&
        recorded.actorId === question.actorId &&
        recorded.threadRef === question.threadRef &&
        pullRef(recorded).toLowerCase() !== pullRef(question).toLowerCase()
      )
        return null;
      return "the merge question is ambiguous or belongs to a different PR or person";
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
    async registeredTurn(tenant: Tenant, session: string, replySeq: number) {
      const [row] = await pg.forTenant(tenant).q(
        `SELECT i.turn_id, (SELECT min(first.seq)::float8 FROM items first WHERE first.tenant_id=$1 AND first.session_id=$2 AND first.turn_id=i.turn_id) AS start FROM items i
        JOIN idempotency q ON q.tenant_id=i.tenant_id AND q.id='chat-pr-question:'||i.turn_id::text
        WHERE i.tenant_id=$1 AND i.session_id=$2 AND i.seq<$3
          AND i.seq>COALESCE((SELECT MAX(seq) FROM items WHERE tenant_id=$1 AND session_id=$2 AND seq<$3 AND kind IN ${USER_KINDS}),-1)
          AND ((i.kind='AgentMessage' AND i.variant IS NULL) OR (i.kind='ToolCall' AND i.body->>'action'='post'))
        ORDER BY i.seq DESC LIMIT 1`,
        [tenant.id, session, replySeq],
      );
      return typeof row?.turn_id === "string" && typeof row.start === "number" && Number.isSafeInteger(row.start)
        ? { id: row.turn_id, start: row.start }
        : undefined;
    },
    async consumed(tenant: Tenant, replyId: string, question: MergeQuestion) {
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT 1 FROM idempotency WHERE tenant_id=$1 AND id=$2", [tenant.id, mergeClaimKey(replyId, question)]);
      return rows.length !== 0;
    },
    async bindPost(
      tenant: Tenant,
      question: MergeQuestion & { at: number },
      session: string,
      reply: Run,
      posts: string[],
    ) {
      const slack = reply.request.surface === "slack";
      if (!slack && reply.request.surface !== "web") return "the reply is not from web or Slack";
      const eligible = slack ? posts.filter(singleSlackPost) : posts;
      if (!eligible.length) return "the Slack question cannot be verified as a single post";
      const digests = eligible.map((text) => createHash("sha256").update(text).digest("hex"));
      const [bound] = await pg.forTenant(tenant).q(
        `WITH proof AS MATERIALIZED (
        SELECT ${questionReceipt} AS receipt FROM idempotency q,
          (SELECT $4::text AS session,$5::bigint AS reply_seq,$6::bigint AS replied) b
        WHERE q.tenant_id=$1 AND q.id=$2 AND q.json=$3::jsonb
      ), verified AS (SELECT receipt FROM proof WHERE receipt->>'digest'=ANY($7::text[])
          AND (receipt->>'delivery' IS NOT NULL)=$8::boolean),
      saved AS (UPDATE idempotency q SET json=q.json || jsonb_build_object('receipt',verified.receipt) FROM verified
        WHERE q.tenant_id=$1 AND q.id=$2 AND q.json=$3::jsonb AND NOT (q.json ? 'receipt') RETURNING verified.receipt)
        SELECT COALESCE((SELECT receipt FROM saved),(SELECT receipt FROM verified WHERE receipt=$3::jsonb->'receipt')) AS receipt, $3::jsonb->'boundary'->'seq' AS boundary, CASE
          WHEN NOT ($3::jsonb ? 'boundary') THEN 'the registration predates question receipts'
          WHEN NOT EXISTS (SELECT 1 FROM proof) THEN 'the question registration changed'
          WHEN (SELECT receipt FROM proof) IS NULL THEN 'there is no unique verified delivery for this question'
          WHEN (SELECT receipt->>'digest' FROM proof)<>ALL($7::text[]) THEN 'the question text differs from the delivered post'
          ELSE 'the original delivery identity changed' END AS reason`,
        [
          tenant.id,
          question.key,
          jsonbStringify(question),
          session,
          reply.turnUserSeq,
          reply.createdAt,
          digests,
          slack,
        ],
      );
      const receipt = bound?.receipt as { digest: string; seq: number } | undefined;
      const text = eligible[digests.indexOf(receipt?.digest ?? "")];
      return receipt && text && typeof bound?.boundary === "number"
        ? { question: { ...question, receipt }, text, seq: receipt.seq, boundary: bound.boundary }
        : String(bound?.reason ?? "the delivered question is unavailable");
    },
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
      question: MergeQuestion & { at: number },
      live: Run,
      reply: Run,
      inputs: ChatInput[],
      lastUserItem: Pick<Item, "sessionId" | "seq">,
      selector: ChatInputSelector = { kind: "live", completed: {} },
    ) {
      const key = mergeClaimKey(reply.id, question);
      const { sql, parameter } = chatInputs(selector);
      const watch = selector.kind === "watch" ? selector.cron : null;
      const [row] = await pg.forTenant(tenant).q(
        `WITH current_inputs AS (${sql}),
         clock AS (SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS ms),
         checked AS (
           SELECT COALESCE(jsonb_agg(i),'[]'::jsonb) = $14::jsonb AND
             (SELECT MAX(seq) FROM items WHERE tenant_id=$1 AND session_id=$12 AND seq >= $13
              AND kind IN ${USER_KINDS} AND variant IS NULL) = $13 AS unchanged FROM current_inputs i
         ),
         eligible AS (
           SELECT ms, CASE
             WHEN (r.status='running' AND r.lease_token=$8 AND r.lease_expires_at>ms) IS NOT TRUE THEN 'the submitting lease changed'
             WHEN (q.json=$10::jsonb AND NOT (q.json ? 'ambiguous') AND $11::bigint <= $6::bigint AND $6::bigint <= ms) IS NOT TRUE THEN 'the registered question changed'
             WHEN $15::bigint IS NULL THEN NULL
             WHEN ms >= $15::bigint THEN 'the watch or retention window expired'
             WHEN NOT EXISTS (SELECT 1 FROM crons c WHERE c.tenant_id=$1 AND c.id=$16 AND c.json=$17::jsonb FOR SHARE) THEN 'the watch changed or stopped'
             WHEN NOT EXISTS (
               SELECT 1 FROM runs original WHERE original.tenant_id=$1 AND original.id=$18
                 AND original.status='done' AND original.last_stop IS NULL AND original.result::jsonb=$19::jsonb
                 AND original.session_id=q.json->>'threadRef' AND original.turn_user_seq=$13
                 AND original.request::jsonb->'actor'->>'id'=$17::jsonb->>'owner'
                 AND original.created_at=$6 AND NOT original.bot_limited FOR SHARE
             ) THEN 'the original reply changed or did not finish normally'
             WHEN (q.json->'receipt'=${questionReceipt}) IS NOT TRUE THEN 'the delivered question changed or is no longer verifiable'
           END AS hold FROM clock CROSS JOIN (SELECT $12::text AS session,$13::bigint AS reply_seq,$6::bigint AS replied) b
           LEFT JOIN runs r ON r.tenant_id=$1 AND r.id=$7
           LEFT JOIN idempotency q ON q.tenant_id=$1 AND q.id=$9
         ), claimed AS (
           INSERT INTO idempotency(tenant_id,id,json)
           SELECT $1,$5,jsonb_build_object('key',$5::text,'at',ms) FROM checked,eligible WHERE unchanged AND hold IS NULL
           ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id
         ) SELECT unchanged, hold, EXISTS(SELECT 1 FROM claimed) AS claimed FROM checked,eligible`,
        [
          tenant.id,
          [reply.id, live.id],
          [reply.sessionId, live.sessionId],
          parameter,
          key,
          reply.createdAt,
          live.id,
          live.leaseToken,
          question.key,
          jsonbStringify(question),
          question.at,
          lastUserItem.sessionId,
          lastUserItem.seq,
          jsonbStringify(inputs),
          selector.kind === "watch" ? watchDeadline(selector.cron, selector.since) : null,
          watch?.id ?? null,
          watch ? jsonbStringify(watch) : null,
          reply.id,
          watch && completedWatchReply(reply) ? jsonbStringify(reply.result) : null,
        ],
      );
      if (row!.claimed === true) return "claimed";
      if (row?.hold !== null) return watch && typeof row?.hold === "string" ? { hold: row.hold } : "expired";
      if (row!.unchanged == null) return "expired";
      return row!.unchanged === true ? "used" : "changed";
    },
    async record(tenant: Tenant, question: MergeQuestion): Promise<boolean> {
      const at = Date.now();
      const [row] = await pg.forTenant(tenant).q(
        `INSERT INTO idempotency (tenant_id, id, json)
         SELECT $1,$2,$3::jsonb || COALESCE((SELECT jsonb_build_object('boundary',jsonb_build_object(
           'session',s.id,'seq',COALESCE((SELECT MAX(seq) FROM items WHERE tenant_id=$1 AND session_id=s.id),-1)))
           FROM sessions s WHERE s.tenant_id=$1 AND s.thread_ref=$3::jsonb->>'threadRef' AND $2 LIKE 'chat-pr-question:%'),'{}'::jsonb)
         ON CONFLICT (tenant_id, id) DO UPDATE SET json = idempotency.json || '{"ambiguous":true}'::jsonb
         WHERE idempotency.tenant_id = $1 AND NOT (idempotency.json ? 'ambiguous')
           AND NOT (idempotency.json @> (EXCLUDED.json - 'at' - 'sha' - 'from' - 'boundary'))
         RETURNING NOT (json ? 'ambiguous') AS valid`,
        [tenant.id, question.key, jsonbStringify({ ...question, at })],
      );
      if (row) return row.valid === true;
      const existing = await matches(tenant, question, at);
      return existing !== null && typeof existing !== "string";
    },
  };
}
