import { CHAT_INPUTS, unansweredBoundary } from "../runs/postgres-run-signal-store.ts";
import type { ChatInput, UnansweredBoundary } from "../runs/run-signal-store.ts";
import type { Run } from "../runs/run-store.ts";
import { USER_KINDS, type Item } from "../sessions/items.ts";
import type { PgPool, TenantDb } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { jsonbStringify } from "../util/text.ts";
import type { MergeTarget, PullOrigin, ReviewedTarget } from "./merge-gate.ts";
import { pullIdentity, pullRef, reassessScope } from "./merge-context.ts";
import { createHash, randomUUID } from "node:crypto";

interface MergeQuestion extends ReviewedTarget {
  key: string;
  threadRef: string;
  actorId: string;
  disclosure?: string;
  replyRunId?: string;
}

interface ChatEvidence {
  runIds: string[];
  inputs: ChatInput[];
  lastUserItem: Pick<Item, "sessionId" | "seq">;
  completed: Record<string, number>;
  boundary?: UnansweredBoundary;
}

type Opening = { threadRef: string; actorId: string; replyRunId: string };
type Attempt = Opening & { at: number; pull?: number };
type MergeNotes = { through: number; noted: number[] };
type Query = TenantDb["q"];

const CREATED_WITHIN_MS = 2 * 60_000;

export const mergeClaimKey = (id: string, q: Pick<MergeQuestion, "owner" | "repo" | "number">) =>
  `chat-merge:${id}:${pullRef(q)}`;

export const openedKey = (threadRef: string, target: MergeTarget) =>
  `chat-pr-opened:${threadRef}:${pullIdentity(target)}`;
const notesKey = (sessionId: string) => `chat-merge-notes:${sessionId}`;

export type MergeQuestionStore = ReturnType<typeof createMergeQuestionStore>;

export function createMergeQuestionStore(pg: PgPool) {
  const resolving = new Map<string, Promise<Record<string, unknown>>>();
  async function matches(
    tenant: Tenant,
    question: MergeQuestion | Pick<MergeQuestion, "key" | "threadRef">,
    repliedAt: number,
  ) {
    const [row] = await pg.forTenant(tenant).q(
      `SELECT NOT (json ? 'ambiguous') AND json @> ($3::jsonb - 'sha' - 'from') AS same_pr, json
       FROM idempotency WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, question.key, jsonbStringify(question)],
    );
    if (!row) return null;
    const recorded = row.json as MergeQuestion & { at: number };
    if (row.same_pr !== true) return "the merge question is ambiguous or belongs to a different PR or person";
    const { sha, at, disclosure, replyRunId } = recorded;
    if (
      typeof recorded.owner !== "string" ||
      typeof recorded.repo !== "string" ||
      !Number.isSafeInteger(recorded.number) ||
      typeof sha !== "string" ||
      typeof recorded.from !== "string" ||
      !Number.isSafeInteger(at) ||
      !(at <= repliedAt && repliedAt <= Date.now()) ||
      (disclosure !== undefined && typeof disclosure !== "string") ||
      (replyRunId !== undefined && typeof replyRunId !== "string")
    )
      return "the question or reply has invalid evidence or timestamps";
    return recorded;
  }
  async function put(q: Query, tenant: Tenant, question: MergeQuestion & { ambiguous?: true }, questionOnly = false) {
    const [row] = await q(
      `INSERT INTO idempotency (tenant_id, id, json) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, id) DO UPDATE SET json = idempotency.json || '{"ambiguous":true}'::jsonb
       WHERE idempotency.tenant_id = $1 AND NOT (idempotency.json ? 'ambiguous')
         AND NOT ($4::boolean AND NOT (idempotency.json ? 'disclosure')
           AND idempotency.json @> (EXCLUDED.json - 'at' - 'sha' - 'from' - 'owner' - 'repo' - 'number'))
         AND NOT (idempotency.json @> (EXCLUDED.json - 'at' - 'sha' - 'from'))
       RETURNING NOT (json ? 'ambiguous') AS valid`,
      [tenant.id, question.key, jsonbStringify({ ...question, at: Date.now() }), questionOnly],
    );
    return row && row.valid === true;
  }
  return {
    matches,
    async scope(
      tenant: Tenant,
      reply: Run,
      prior: string,
      question: (MergeQuestion & { at: number }) | null,
      chat: string,
      text: string,
      age: number,
      resolve: () => Promise<Record<string, unknown>>,
    ) {
      const evidence = JSON.stringify([reply.id, reply.request.actor.id, reply.sessionId, prior, question, chat, text]);
      const key = `chat-pr-scope:v2:${createHash("sha256").update(evidence).digest("hex")}`;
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
        const { consent, requests, exactRevision, reason, withdrawal } = await resolve();
        if (consent === undefined) return { reason };
        const verdict = { consent, requests, exactRevision, reason, withdrawal, age };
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
          if (checked === original || checked.consent === undefined) return checked;
          const { consent, requests, exactRevision, reason, withdrawal } = checked;
          const verdict = { consent, requests, exactRevision, reason, withdrawal, age };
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
      { runIds, inputs, lastUserItem, completed, boundary }: ChatEvidence,
      askedAt: number,
      reusable = false,
    ) {
      const key = mergeClaimKey(reply.id, question);
      const [row] = await pg.forTenant(tenant).q(
        `WITH current_inputs AS (${CHAT_INPUTS}),
         clock AS (SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS ms),
         checked AS (
           SELECT COALESCE(jsonb_agg(i),'[]'::jsonb) = $14::jsonb AND
             (SELECT MAX(seq) FROM items WHERE tenant_id=$1 AND session_id=$12 AND seq >= $13
              AND kind IN ${USER_KINDS} AND variant IS NULL) = $13
             AND (${unansweredBoundary("$15")}) = $16::jsonb AS unchanged FROM current_inputs i
         ),
         eligible AS (
           SELECT ms FROM clock, runs r, idempotency q
           WHERE r.tenant_id=$1 AND q.tenant_id=$1 AND r.id=$7
             AND ($17::boolean OR (r.status='running' AND r.lease_token=$8 AND r.lease_expires_at>ms)) AND q.id=$9 AND NOT (q.json ? 'ambiguous')
             AND q.json = $10::jsonb AND $11::bigint <= $6::bigint AND $6::bigint <= ms
         ), claimed AS (
           INSERT INTO idempotency(tenant_id,id,json)
           SELECT $1,$5,jsonb_build_object('key',$5::text,'at',ms) FROM checked,eligible WHERE unchanged AND NOT $17::boolean
           ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id
         ) SELECT unchanged, EXISTS(SELECT 1 FROM eligible) AS valid, EXISTS(SELECT 1 FROM claimed) AS claimed,
           EXISTS(SELECT 1 FROM idempotency WHERE tenant_id=$1 AND id=$5) AS spent FROM checked`,
        [
          tenant.id,
          runIds,
          [reply.sessionId, live.sessionId],
          jsonbStringify(completed),
          key,
          question.replyRunId === reply.id ? question.at : reply.createdAt,
          live.id,
          live.leaseToken,
          question.key,
          jsonbStringify(question),
          question.at,
          lastUserItem.sessionId,
          lastUserItem.seq,
          jsonbStringify(inputs),
          askedAt,
          boundary && jsonbStringify(boundary),
          reusable,
        ],
      );
      if (row!.claimed === true) return "claimed";
      if (row!.valid !== true) return "expired";
      if (row!.unchanged == null) return "expired";
      if (row!.unchanged !== true) return "changed";
      return reusable && row!.spent !== true ? "claimed" : "used";
    },
    async spent(tenant: Tenant, replyId: string, pull: Pick<MergeQuestion, "owner" | "repo" | "number">) {
      const [row] = await pg
        .forTenant(tenant)
        .q(`SELECT json->'withdrawn' AS withdrawn FROM idempotency WHERE tenant_id=$1 AND id=$2`, [
          tenant.id,
          mergeClaimKey(replyId, pull),
        ]);
      if (!row) return;
      if (!row.withdrawn) return "this reply already approved a merge";
      return (row.withdrawn as { reason: string }).reason || "this approval was withdrawn";
    },
    async withdraw(
      tenant: Tenant,
      replyId: string,
      pull: Pick<MergeQuestion, "owner" | "repo" | "number">,
      withdrawn: { reason: string; model?: string },
    ) {
      const key = mergeClaimKey(replyId, pull);
      await pg
        .forTenant(tenant)
        .q(`INSERT INTO idempotency (tenant_id,id,json) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,id) DO NOTHING`, [
          tenant.id,
          key,
          jsonbStringify({ key, at: Date.now(), withdrawn }),
        ]);
    },
    async open(tenant: Tenant, key: string, opening: Opening) {
      const at = Date.now();
      const id = randomUUID();
      await pg.forTenant(tenant).q(
        `INSERT INTO idempotency AS kept (tenant_id,id,json) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,id) DO UPDATE
         SET json=EXCLUDED.json || jsonb_build_object('openings',(kept.json->'openings') || (EXCLUDED.json->'openings'))`,
        [tenant.id, key, jsonbStringify({ key, at, openings: { [id]: { ...opening, at } } })],
      );
      return id;
    },
    async forget(tenant: Tenant, key: string, attempt: string) {
      await pg
        .forTenant(tenant)
        .q(`UPDATE idempotency SET json=json #- ARRAY['openings',$3] WHERE tenant_id=$1 AND id=$2`, [
          tenant.id,
          key,
          attempt,
        ]);
    },
    async link(
      tenant: Tenant,
      key: string,
      target: ReviewedTarget,
      source: { attempt: string } | Pick<PullOrigin, "createdAt" | "branchPulls">,
    ) {
      await pg.forTenant(tenant).transaction(async (client) => {
        const q: Query = async (text, params) => (await client.query(text, params)).rows;
        const [row] = await q(
          `SELECT json->'openings' AS openings FROM idempotency WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [tenant.id, key],
        );
        const openings = (row?.openings ?? {}) as Record<string, Attempt>;
        const attempts = Object.values(openings);
        let open: Attempt[];
        let certain = true;
        if ("attempt" in source) open = [openings[source.attempt]].filter((attempt) => attempt !== undefined);
        else {
          const linked = new Set(attempts.map(({ pull }) => pull));
          if (linked.has(target.number)) return;
          const near = (createdAt: number, { at }: Attempt) => Math.abs(createdAt - at) <= CREATED_WITHIN_MS;
          open = attempts.filter((attempt) => attempt.pull === undefined && near(source.createdAt, attempt));
          const created = source.branchPulls?.filter(
            (pull) => !linked.has(pull.number) && open.some((attempt) => near(pull.createdAt, attempt)),
          );
          const requests = new Set(open.map(({ replyRunId }) => replyRunId));
          certain = created?.length === 1 && created[0]!.number === target.number && requests.size === 1;
        }
        for (const { threadRef, actorId, replyRunId } of new Map(open.map((o) => [o.threadRef, o])).values()) {
          const opened = { ...target, key: openedKey(threadRef, target), threadRef, actorId, replyRunId };
          if ((await put(q, tenant, certain ? opened : { ...opened, ambiguous: true })) === false)
            swallow("auto-pilot: ambiguous opened PR", opened.key);
        }
        if (!certain || !open.length) return;
        for (const attempt of open) attempt.pull = target.number;
        await q(`UPDATE idempotency SET json=jsonb_set(json,'{openings}',$3::jsonb) WHERE tenant_id=$1 AND id=$2`, [
          tenant.id,
          key,
          jsonbStringify(openings),
        ]);
      });
    },
    async notes(tenant: Tenant, sessionId: string): Promise<MergeNotes> {
      const [row] = await pg
        .forTenant(tenant)
        .q(`SELECT json FROM idempotency WHERE tenant_id=$1 AND id=$2`, [tenant.id, notesKey(sessionId)]);
      return (row?.json as MergeNotes | undefined) ?? { through: 0, noted: [] };
    },
    async saveNotes(tenant: Tenant, sessionId: string, notes: MergeNotes) {
      const key = notesKey(sessionId);
      await pg.forTenant(tenant).q(
        `INSERT INTO idempotency AS kept (tenant_id,id,json) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,id) DO UPDATE
         SET json=EXCLUDED.json WHERE (kept.json->>'through')::bigint < (EXCLUDED.json->>'through')::bigint`,
        [tenant.id, key, jsonbStringify({ key, at: Date.now(), ...notes })],
      );
    },
    async record(tenant: Tenant, question: MergeQuestion, questionOnly = false): Promise<boolean> {
      const valid = await put(
        pg.forTenant(tenant).q,
        tenant,
        question,
        questionOnly && question.disclosure === undefined,
      );
      if (valid !== undefined) return valid;
      const existing = await matches(tenant, question, Date.now());
      return existing !== null && typeof existing !== "string";
    },
  };
}
