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

type Binding = Pick<MergeQuestion, "key" | "actorId" | "threadRef"> & { at: number };
type RecordedQuestion = MergeQuestion & { at: number; preparation?: Binding };

const candidateKey = (q: MergeQuestion) => `${q.key}:${pullRef(q).toLowerCase()}`;

export const mergeClaimKey = (id: string, q: Pick<RecordedQuestion, "owner" | "repo" | "number" | "preparation">) =>
  q.preparation ? `chat-merge:${id}` : `chat-merge:${id}:${pullRef(q)}`;

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  const resolving = new Map<string, Promise<Record<string, unknown>>>();
  async function matches(tenant: Tenant, question: MergeQuestion, repliedAt: number) {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT binding, receipt, receipt @> ($4::jsonb - 'sha' - 'from') AS same_pr FROM (
         SELECT q.json AS binding, CASE WHEN q.json ? 'prepared' THEN c.json ELSE q.json END AS receipt
         FROM idempotency q LEFT JOIN idempotency c ON c.tenant_id = $1 AND c.id = $3 AND q.json ? 'prepared'
         WHERE q.tenant_id = $1 AND q.id = $2
       ) evidence`,
      [tenant.id, question.key, candidateKey(question), jsonbStringify(question)],
    );
    if (!row) return null;
    const binding = row.binding as Binding & { prepared?: true; disclosure?: string };
    const conflict = "the merge question is ambiguous or belongs to a different PR or person";
    const invalid = "the question or reply has invalid evidence or timestamps";
    const timely = (q: Binding) => Number.isSafeInteger(q.at) && q.at <= repliedAt;
    if (
      "ambiguous" in binding ||
      binding.actorId !== question.actorId ||
      binding.threadRef !== question.threadRef ||
      binding.key !== question.key
    )
      return conflict;
    if (!timely(binding) || !(repliedAt <= Date.now())) return invalid;
    if ("prepared" in binding && (binding.prepared !== true || binding.disclosure !== undefined)) return conflict;
    const recorded = row.receipt as RecordedQuestion | null;
    if (!recorded) return null;
    if ("ambiguous" in recorded) return conflict;
    if (row.same_pr !== true) {
      if (
        !binding.prepared &&
        question.key.startsWith("chat-pr-question:") &&
        recorded.disclosure === undefined &&
        pullRef(recorded).toLowerCase() !== pullRef(question).toLowerCase()
      )
        return null;
      return conflict;
    }
    const { sha, from, disclosure } = recorded;
    if (
      !timely(recorded) ||
      typeof sha !== "string" ||
      typeof from !== "string" ||
      (disclosure !== undefined && typeof disclosure !== "string")
    )
      return invalid;
    return binding.prepared ? { ...recorded, preparation: binding } : recorded;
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
      const { preparation, ...receipt } = question;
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
             AND ($15::jsonb IS NULL OR EXISTS (
               SELECT 1 FROM idempotency WHERE tenant_id=$1 AND id=$15::jsonb->>'key' AND json=$15::jsonb))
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
          preparation ? candidateKey(question) : question.key,
          jsonbStringify(receipt),
          question.at,
          lastUserItem.sessionId,
          lastUserItem.seq,
          jsonbStringify(inputs),
          preparation ? jsonbStringify(preparation) : null,
        ],
      );
      if (row!.claimed === true) return "claimed";
      if (row!.valid !== true) return "expired";
      if (row!.unchanged == null) return "expired";
      return row!.unchanged === true ? "used" : "changed";
    },
    async record(tenant: Tenant, question: MergeQuestion, questionOnly = false): Promise<boolean> {
      const at = Date.now();
      const { key, actorId, threadRef } = question;
      const receipt = { ...question, at };
      const entries =
        questionOnly && question.disclosure === undefined
          ? [
              { id: key, value: { key, actorId, threadRef, at, prepared: true } },
              { id: candidateKey(question), value: receipt },
            ]
          : [{ id: key, value: receipt }];
      const rows = await pg.forTenant(tenant).q(
        `INSERT INTO idempotency (tenant_id, id, json)
         SELECT $1, id, value FROM jsonb_to_recordset($2) AS records(id text, value jsonb) ORDER BY id
         ON CONFLICT (tenant_id, id) DO UPDATE SET json = idempotency.json || '{"ambiguous":true}'::jsonb
         WHERE idempotency.tenant_id = $1 AND NOT (idempotency.json ? 'ambiguous')
           AND NOT (idempotency.json @> (EXCLUDED.json - 'at' - 'sha' - 'from'))
         RETURNING NOT (json ? 'ambiguous') AS valid`,
        [tenant.id, jsonbStringify(entries)],
      );
      if (rows.some((row) => row.valid !== true)) return false;
      if (rows.length === entries.length) return true;
      const existing = await matches(tenant, question, Date.now());
      return existing !== null && typeof existing !== "string";
    },
  };
}
