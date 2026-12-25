import { readMessageSource } from "../../plugins/chassis/src/client-surface.ts";
import { rosterIds } from "../directory/person.ts";
import { type PgPool, type PoolClient, withPgTransaction } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { isObj } from "../util/objects.ts";
import type { GoalRecord } from "../agent/goal.ts";
import { isRecallRoom } from "../types.ts";
import type {
  GetItemsOptions,
  ScreenedLabels,
  SessionScreeningState,
  SessionStore,
  SessionWriter,
  TranscriptItem,
} from "./session-store.ts";
import { DuplicateCallError, userMessagePreview } from "./session-store.ts";
import { CLEARED } from "../../plugins/chassis/src/main-chat.ts";
import {
  authoredUserTurn,
  ITEM_COLUMNS,
  type Item,
  isUserItem,
  msOf,
  type NewItem,
  normalizeTurnId,
  ROOM_SOURCES_FIELD,
  storedItem,
  TENANT,
  tsOf,
  typedBy,
  USER_KINDS,
  userTurn,
} from "./items.ts";

function rowToGoal(r: Record<string, unknown>): GoalRecord {
  return {
    objective: r.objective as string,
    status: r.status as GoalRecord["status"],
    tokensUsed: Number(r.tokens_used),
    createdAt: (r.created_at as Date).getTime(),
    updatedAt: (r.updated_at as Date).getTime(),
    ...(r.floor != null ? { floor: r.floor as GoalRecord["floor"] } : {}),
    ...(r.token_cap != null ? { capTokens: Number(r.token_cap) } : {}),
    ...(r.active_ms != null ? { activeMs: Number(r.active_ms) } : {}),
    ...(r.active_since != null ? { activeSince: (r.active_since as Date).getTime() } : {}),
    ...(r.completion_note != null ? { completionNote: r.completion_note as string } : {}),
    ...(r.cancel_note != null ? { cancelNote: r.cancel_note as string } : {}),
    ...(r.governor != null ? { governor: r.governor as GoalRecord["governor"] } : {}),
    ...(r.pause_reason != null ? { pauseReason: r.pause_reason as string } : {}),
  };
}

function rowToItem(r: Record<string, unknown>): Item {
  return {
    sessionId: r.session_id as string,
    seq: Number(r.seq),
    createdAt: Number(r.created_at),
    ...Object.fromEntries(
      ITEM_COLUMNS.map(([, key, type]) => [
        key,
        type === "bigint" && r[key] != null ? Number(r[key]) : (r[key] ?? null),
      ]),
    ),
  } as Item;
}

const receiptKeys = new Set(["kind", "turnId", "callId", "isError", "hidden", "body"]);
const historyKeys = new Set([...receiptKeys, "author", "externalId", "variant", "text", "targetSeq"]);
function itemFields(alias: "i" | "r", compact = false, indexed = false) {
  const fields = ITEM_COLUMNS.flatMap(([column, key]) => {
    if (compact && !historyKeys.has(key)) return [];
    if (indexed && key === "text")
      return `CASE WHEN i.kind = 'AgentMessage' THEN COALESCE(m.digest, i.text) ELSE i.text END AS text`;
    if (compact && key === "body")
      return `CASE i.kind
        WHEN 'AgentMessage' THEN jsonb_build_object('hidden', i.body->'hidden',
          'files', CASE WHEN i.variant = 'files_delivered' THEN i.body->'files' END)
        WHEN 'ToolCall' THEN jsonb_build_object('hidden', i.body->'hidden', 'action', i.body->'action', 'text', ${indexed ? "COALESCE(to_jsonb(m.digest), i.body->'text')" : "i.body->'text'"})
        ELSE i.body - 'wire' - '${ROOM_SOURCES_FIELD}' END AS body`;
    if (alias === "r" && !receiptKeys.has(key)) return [];
    const field = `${alias}.${column}`;
    if (alias === "r" && key === "body")
      return `jsonb_build_object('ok', ${field}->'ok', 'files', ${field}->'files', 'hidden', ${field}->'hidden') AS "${key}"`;
    return `${column === "blob_sha" ? `encode(${field}, 'hex')` : field} AS "${key}"`;
  });
  return `${alias}.session_id, ${alias}.seq, ${fields.join(",")}, ${msOf(`${alias}.created_at`)} AS created_at`;
}
const ITEM_FIELDS = itemFields("i");
const HISTORY_FIELDS = itemFields("i", true);
const REPORT_FIELDS = `i.session_id, i.seq, i.kind, i.hidden, i.variant, ${msOf("i.created_at")} AS created_at,
  CASE WHEN i.kind = 'AgentMessage' THEN i.text END AS text,
  jsonb_build_object('hidden', i.body->'hidden', 'action', i.body->'action',
    'text', CASE WHEN i.kind = 'ToolCall' THEN i.body->'text' END) AS body`;
const POST_RECEIPT = `, CASE WHEN i.kind = 'ToolCall' THEN (
  SELECT to_jsonb(receipt) FROM (
    SELECT ${itemFields("r")} FROM items r
    WHERE r.tenant_id = i.tenant_id AND r.session_id = i.session_id AND r.kind = 'ToolResult'
      AND md5(r.call_id) = md5(i.call_id) AND r.call_id = i.call_id
      AND r.turn_id IS NOT DISTINCT FROM i.turn_id AND r.seq > i.seq
    ORDER BY r.seq LIMIT 1
  ) receipt) END AS post_receipt`;
const ITEM_FROM = "items i";
const INDEXED_FIELDS = `${itemFields("i", true, true)}, m.digest, m.bytes, m.links`;
const INDEXED_FROM = `${ITEM_FROM} LEFT JOIN LATERAL (SELECT digest, bytes, links FROM merge_report_index r
  WHERE r.tenant_id = i.tenant_id AND r.session_id = i.session_id AND r.seq = i.seq LIMIT 1) m ON true`;
const RETAINED_FROM = `coalesce((SELECT c.through_seq + 1 FROM items c
  WHERE c.tenant_id = ${TENANT} AND c.session_id = $1 AND c.kind = 'ContextCompaction'
    AND c.through_seq IS NOT NULL AND c.text IS NOT NULL ORDER BY c.seq DESC LIMIT 1), 0)`;
const clearMarker = (alias: string) =>
  `${alias}.kind = 'ContextCompaction' AND ${alias}.body @> '${JSON.stringify(CLEARED)}'`;
export const followUpBoundary = (alias: "i" | "m") => `${alias}.kind = 'Retraction' OR (${clearMarker(alias)})`;
const LAST_CLEAR = `SELECT MAX(c.seq) FROM items c WHERE c.tenant_id = ${TENANT} AND c.session_id = $1 AND ${clearMarker("c")}`;

const LAST_ACTIVITY_DEBOUNCE_MS = 60_000;
const FIRST_PREVIEW_LEN = 160;
const LAST_PREVIEW_LEN = 100;
const storedPreview = (item: Item, maxLen: number): string => pgTextSafe(userMessagePreview(item.text ?? "", maxLen));

export const lockSession = (client: PoolClient, sessionId: string) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [sessionId]);

const receipt = (item: string): string => `COALESCE(${item}.body @> '{"slackReplyReceipt":true}'::jsonb, false)`;

function transcriptItemPredicate(alias: string): string {
  return `NOT (
    ${alias}.kind = 'UserMessage' AND ${receipt(alias)}
    AND (
      SELECT 1 FROM items received
      WHERE received.tenant_id = ${alias}.tenant_id AND received.session_id = ${alias}.session_id
        AND received.kind = 'UserMessage' AND received.external_id = ${alias}.external_id
        AND NOT ${receipt("received")}
      LIMIT 1
    ) IS NOT NULL
  )`;
}

export function createSessionItems(deps: {
  db: PgPool;
  now: () => number;
}): Pick<
  SessionStore,
  | "append"
  | "appendMany"
  | "appendEdit"
  | "appendCopies"
  | "countItemsBefore"
  | "latestToolSteps"
  | "latestItemSeq"
  | "appendClear"
  | "goals"
  | "setGoal"
  | "appendDelivery"
  | "getItems"
  | "indexReports"
  | "turnRoomSources"
  | "userItemSeqs"
  | "getContextWindow"
  | "latestRosterItem"
  | "screeningState"
  | "getItem"
  | "visibleItems"
  | "visibleItemsMany"
  | "latestVisiblePromptAt"
  | "recentPrompts"
> {
  const { db, now } = deps;
  const { pool, q } = db;

  const readItems = async (
    sessionId: string,
    opts?: GetItemsOptions & { receiptsFor?: readonly string[] },
    principalId?: string,
  ): Promise<TranscriptItem[]> => {
    const params: unknown[] = [sessionId, opts?.sinceSeq ?? 0];
    const history =
      opts?.messagesOnly === "chat" || opts?.messagesOnly === "instructions" ? opts.historyPage : undefined;
    const index = history?.compact && !opts?.seqs && opts?.messagesOnly === "chat" ? history.index : undefined;
    const compactFields = index ? INDEXED_FIELDS : HISTORY_FIELDS;
    const fields =
      history?.compact && opts?.seqs && opts.messagesOnly === "chat"
        ? REPORT_FIELDS
        : (history?.compact ? compactFields : ITEM_FIELDS) + (opts?.messagesOnly === "chat" ? POST_RECEIPT : "");
    let sql = `SELECT ${fields} FROM ${index ? INDEXED_FROM : ITEM_FROM} WHERE i.tenant_id = ${TENANT} AND i.session_id = $1 AND i.seq >= $2`;
    if (principalId !== undefined) {
      params.push(rosterIds(principalId));
      sql += ` AND EXISTS (SELECT 1 FROM participants p WHERE p.session_id = i.session_id AND p.principal_id = ANY($${params.length}::text[]))`;
    }
    if (opts?.sinceClear) sql += ` AND i.seq >= COALESCE((${LAST_CLEAR}), 0)`;
    if (opts?.seqs) {
      if (!opts.seqs.length) return [];
      params.push(opts.seqs);
      sql += ` AND i.seq = ANY($${params.length}::bigint[])`;
    }
    if (opts?.targetSeqs) {
      if (!opts.targetSeqs.length) return [];
      params.push(opts.targetSeqs);
      sql += ` AND i.target_seq = ANY($${params.length}::bigint[])`;
    }
    if (opts?.receiptsFor) {
      params.push(opts.receiptsFor);
      sql += ` AND i.external_id = ANY($${params.length}::text[]) AND i.kind = 'UserMessage' AND ${receipt("i")}`;
    }
    if (opts?.messagesOnly === "user") sql += ` AND i.kind IN ${USER_KINDS} AND i.variant IS NULL`;
    else if (opts?.messagesOnly === "followUps")
      sql += ` AND ((i.kind IN ${USER_KINDS} AND i.variant IS NULL
        AND (i.hidden IS NOT TRUE OR i.seq = (
          SELECT MAX(u.seq) FROM items u WHERE u.tenant_id = ${TENANT} AND u.session_id = $1
            AND u.kind IN ${USER_KINDS} AND u.variant IS NULL))) OR ${followUpBoundary("i")})`;
    else if (opts?.messagesOnly === "instructions")
      sql += ` AND ((i.kind IN ${USER_KINDS} AND i.hidden IS NOT TRUE) OR i.kind = 'Retraction')`;
    else if (opts?.messagesOnly === "chat")
      sql += ` AND (i.kind IN ${USER_KINDS} OR i.kind IN ('AgentMessage','Retraction') OR (i.kind='ToolCall' AND i.body->>'action'='post') OR (${clearMarker("i")}))
        AND NOT (i.kind = 'UserMessage' AND i.hidden IS TRUE AND EXISTS (
          SELECT 1 FROM items h WHERE h.tenant_id = i.tenant_id AND h.session_id = i.session_id
            AND h.seq = i.seq - 1 AND h.kind = i.kind AND h.hidden IS TRUE))`;
    else if (opts?.messagesOnly)
      sql += " AND i.kind IN ('UserMessage', 'SteeringMessage', 'AgentMessage') AND i.variant IS NULL";
    if (opts?.transcript) sql += ` AND ${transcriptItemPredicate("i")}`;
    if (opts?.beforeSeq !== undefined) {
      params.push(opts.beforeSeq);
      sql += ` AND i.seq < $${params.length}`;
    }
    if (opts?.turnId !== undefined) {
      params.push(opts.turnId);
      sql += ` AND i.turn_id = $${params.length}::uuid`;
    }
    sql += " ORDER BY i.seq DESC";
    if (opts?.limit !== undefined) {
      params.push(opts.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (history) {
      if (opts?.limit === undefined) throw new Error("history pages require a row limit");
      const rowLimit = `$${params.length}`;
      params.push(history.maxBytes, history.maxRowBytes);
      sql = `WITH sized AS MATERIALIZED (
        SELECT payload, seq, SUM(octet_length(payload::text)) OVER page AS page_bytes, ROW_NUMBER() OVER page AS position
        FROM (SELECT row_to_json(candidate) AS payload, seq FROM (${sql}) candidate ORDER BY seq DESC OFFSET 0) encoded
        WINDOW page AS (ORDER BY seq DESC ROWS UNBOUNDED PRECEDING) ORDER BY seq DESC
      ), overflow AS (
        SELECT position FROM sized WHERE position > 1 AND page_bytes > $${params.length - 1} LIMIT 1
      ) SELECT CASE WHEN page_bytes <= $${params.length} THEN payload END AS history_item, page_bytes,
        EXISTS (SELECT FROM overflow) AS overflow FROM (
          SELECT * FROM sized LIMIT COALESCE((SELECT position - 1 FROM overflow), ${rowLimit})
        ) page ORDER BY seq DESC`;
    }
    const query = index ? db.forTenant(index.tenant).q : q;
    const rows = await query(sql, params, {
      ...(history && { jit: false }),
      ...(opts?.signal && { signal: opts.signal }),
    });
    const items = rows
      .map((entry) => {
        const row = history ? entry.history_item : entry;
        if (!isObj(row)) throw new Error("a conversation row exceeds the history memory budget");
        const item = rowToItem(row);
        if (index && row.digest != null) {
          const { digest, bytes, links } = row;
          if (
            typeof digest !== "string" ||
            typeof bytes !== "number" ||
            !Array.isArray(links) ||
            !links.every((link) => typeof link === "string")
          )
            throw new Error("invalid report index");
          index.reports.set(item.seq, { digest, bytes, links });
        }
        return isObj(row.post_receipt) ? { ...item, postReceipt: rowToItem(row.post_receipt) } : item;
      })
      .reverse();
    if (opts?.messagesOnly === "chat" || history) {
      const clear = items.findLastIndex((i) => i.kind === "ContextCompaction");
      if (clear >= 0) return items.slice(clear + 1);
      history?.onPage(Number(rows.at(-1)?.page_bytes ?? 0), rows[0]?.overflow === true);
      return items;
    }
    const delivered =
      opts?.transcript && opts.sinceSeq !== undefined ? items.flatMap((item) => item.externalId ?? []) : [];
    if (!delivered.length) return items;
    const receipts = await readItems(sessionId, { receiptsFor: delivered, beforeSeq: opts!.sinceSeq });
    const replaced = new Map(receipts.map((receipt) => [receipt.externalId, receipt.seq]));
    return items.map((item) => {
      const replacesSeq = replaced.get(item.externalId);
      return replacesSeq === undefined ? item : { ...item, replacesSeq };
    });
  };

  const withSessionLock = async <T>(
    writer: SessionWriter,
    fn: (client: PoolClient) => Promise<T>,
    joined?: PoolClient,
  ): Promise<T> => {
    const locked = async (client: PoolClient) => {
      await lockSession(client, writer.sessionId);
      if (writer.turnId && writer.runLeaseToken) {
        const held = await client.query(
          "SELECT 1 FROM runs WHERE id = $1 AND lease_token = $2 AND status = 'running' FOR SHARE",
          [writer.turnId, writer.runLeaseToken],
        );
        if (!held.rowCount) throw new Error(`run ${writer.turnId} no longer holds its claim; write refused`);
      }
      return fn(client);
    };
    return joined ? locked(joined) : withPgTransaction(await pool(), locked);
  };

  const nextSeq = async (client: PoolClient, sessionId: string): Promise<number> => {
    const max = await client.query(
      `SELECT GREATEST(
         COALESCE((SELECT MAX(seq) FROM items WHERE tenant_id = ${TENANT} AND session_id = $1), -1) + 1,
         COALESCE((SELECT messages FROM sessions WHERE id = $1), 0)) AS n`,
      [sessionId],
    );
    return Number(max.rows[0]!.n);
  };

  const insertItems = async (
    client: PoolClient,
    sessionId: string,
    entries: readonly NewItem[],
    turnId?: string,
  ): Promise<Item[]> => {
    if (!entries.length) return [];
    const startSeq = await nextSeq(client, sessionId);
    const createdAt = now();
    const items = entries.map((entry, index) =>
      storedItem(JSON.parse(jsonbStringify(entry)) as NewItem, { sessionId, seq: startSeq + index, createdAt, turnId }),
    );
    const userTurns = items.filter((item) => isUserItem(item) && item.body.overheard !== true);
    const firstUser = userTurns[0];
    const lastUser = userTurns[userTurns.length - 1];
    await client
      .query(
        `WITH inserted AS (
           INSERT INTO items(tenant_id, session_id, seq, ${ITEM_COLUMNS.map(([column]) => column).join(",")}, created_at)
           SELECT ${TENANT}, $1, i.seq, ${ITEM_COLUMNS.map(([column, key]) => (column === "blob_sha" ? `decode(i."${key}", 'hex')` : `i."${key}"`)).join(",")}, ${tsOf("$2::bigint")}
           FROM jsonb_to_recordset($9::jsonb) AS i(seq bigint, ${ITEM_COLUMNS.map(([, key, type]) => `"${key}" ${type}`).join(",")})
           ORDER BY i.seq)
         UPDATE sessions
            SET last_activity = CASE WHEN last_activity >= $2::bigint - ${LAST_ACTIVITY_DEBOUNCE_MS}
                                     THEN last_activity
                                     ELSE GREATEST(COALESCE(last_activity, 0), $2::bigint) END,
                messages = $3,
                turns = CASE WHEN turns IS NULL OR messages IS DISTINCT FROM $5
                             THEN (SELECT COUNT(*) FROM items t WHERE t.tenant_id = ${TENANT} AND t.session_id = $1 AND ${userTurn("t")}) + $4
                             ELSE turns + $4 END,
                first_user_preview = CASE WHEN first_user_preview IS NULL AND turns = 0 AND messages = $5
                                          THEN $6 ELSE first_user_preview END,
                first_user_source = COALESCE(first_user_source, $10::jsonb),
                last_user_preview = COALESCE($7, last_user_preview),
                last_user_activity = CASE WHEN $8::boolean THEN GREATEST(COALESCE(last_user_activity, 0), $2::bigint)
                                          ELSE last_user_activity END
          WHERE id = $1`,
        [
          sessionId,
          createdAt,
          startSeq + items.length,
          userTurns.length,
          startSeq,
          firstUser ? storedPreview(firstUser, FIRST_PREVIEW_LEN) : null,
          lastUser ? storedPreview(lastUser, LAST_PREVIEW_LEN) : null,
          items.some(isUserItem),
          jsonbStringify(items),
          jsonbStringify(readMessageSource(userTurns.find((item) => typedBy(item) && item.body.source)?.body.source)) ??
            null,
        ],
      )
      .catch((err: unknown) => {
        const e = err as { code?: unknown; constraint?: unknown };
        if (e?.code !== "23505" || e.constraint !== "items_one_call_per_kind") throw err;
        throw new DuplicateCallError(
          sessionId,
          items.flatMap((item) => (item.callId ? [item.callId] : [])),
          { cause: err },
        );
      });
    return items;
  };

  return {
    async append(writer: SessionWriter, item: NewItem, client?: PoolClient): Promise<Item> {
      if (!client) return (await this.appendMany(writer, [item]))[0]!;
      return (
        await withSessionLock(writer, (tx) => insertItems(tx, writer.sessionId, [item], writer.turnId), client)
      )[0]!;
    },

    async appendMany(writer: SessionWriter, items: readonly NewItem[]): Promise<Item[]> {
      return withSessionLock(writer, (client) => insertItems(client, writer.sessionId, items, writer.turnId));
    },

    async appendCopies(writer, items) {
      return withSessionLock(writer, async (client) => {
        const sources = new Set(items.map((item) => item.seq));
        const kept = items.filter((item) => item.targetSeq === null || sources.has(item.targetSeq));
        const start = await nextSeq(client, writer.sessionId);
        const seqs = new Map(kept.map((item, index) => [item.seq, start + index]));
        const copies = kept.map(({ sessionId: _sessionId, seq: _seq, createdAt: _createdAt, ...item }) => ({
          ...item,
          targetSeq: item.targetSeq === null ? null : seqs.get(item.targetSeq)!,
        }));
        return insertItems(client, writer.sessionId, copies, writer.turnId);
      });
    },

    async appendClear(tenant, writer, clear) {
      const SEQS = `SELECT (SELECT MAX(seq) FROM items WHERE tenant_id = ${TENANT} AND session_id = $1) AS last, (${LAST_CLEAR}) AS cleared`;
      for (;;) {
        const [busy, seqs, carry] = await Promise.all([
          clear.busy(),
          db.forTenant(tenant).q(SEQS, [writer.sessionId]),
          clear.carry(),
        ]);
        if (busy) return "busy";
        const { last, cleared } = seqs[0] ?? {};
        if (last == null || last === cleared) return "cleared";
        const written = await withSessionLock(writer, async (client) => {
          const now = (await client.query(SEQS, [writer.sessionId])).rows[0] ?? {};
          if (now.last === now.cleared) return true;
          if (now.last !== last) return false;
          await insertItems(
            client,
            writer.sessionId,
            [{ kind: "ContextCompaction", text: clear.text, throughSeq: Number(last), body: { ...CLEARED, ...carry } }],
            writer.turnId,
          );
          return true;
        });
        if (written) return "cleared";
      }
    },

    async appendEdit(writer, edit, replaces) {
      return withSessionLock(writer, async (client) => {
        const { rows } = await client.query(
          `SELECT COALESCE(MAX(seq), $2) AS latest FROM items
            WHERE tenant_id = ${TENANT} AND session_id = $1 AND target_seq = $2`,
          [writer.sessionId, edit.targetSeq],
        );
        if (Number(rows[0]!.latest) !== replaces) return null;
        return (await insertItems(client, writer.sessionId, [edit], writer.turnId))[0]!;
      });
    },

    async countItemsBefore(sessionId, beforeSeq, principalId) {
      const params: unknown[] = [sessionId, beforeSeq];
      let sql = `SELECT count(*)::int AS n FROM items i WHERE i.tenant_id = ${TENANT} AND i.session_id = $1 AND i.seq < $2 AND ${transcriptItemPredicate("i")}`;
      if (principalId !== undefined) {
        params.push(rosterIds(principalId));
        sql +=
          " AND EXISTS (SELECT 1 FROM participants p WHERE p.session_id = i.session_id AND p.principal_id = ANY($3::text[]))";
      }
      const rows = await q(sql, params);
      return Number(rows[0]?.n ?? 0);
    },

    async latestToolSteps(turnIds) {
      if (!turnIds.length) return new Map();
      const rows = await q(
        `SELECT t.id::text AS turn_id, s.tool, ${msOf("s.created_at")} AS at, p.purpose
           FROM unnest($1::uuid[]) AS t(id)
           CROSS JOIN LATERAL (SELECT tool, created_at FROM items WHERE tenant_id = ${TENANT} AND turn_id = t.id
                                 AND kind IN ('ToolCall', 'ToolResult') ORDER BY seq DESC LIMIT 1) s
           LEFT JOIN LATERAL (SELECT btrim(body->>'purpose') AS purpose FROM items WHERE tenant_id = ${TENANT}
                                AND turn_id = t.id AND kind = 'ToolCall' AND btrim(body->>'purpose') <> ''
                              ORDER BY seq DESC LIMIT 1) p ON true`,
        [[...new Set(turnIds.map((id) => id.toLowerCase()))]],
      );
      return new Map(
        rows.map((r) => [
          String(r.turn_id),
          { tool: String(r.tool ?? ""), at: Number(r.at), ...(r.purpose ? { purpose: String(r.purpose) } : {}) },
        ]),
      );
    },

    async latestItemSeq(sessionId): Promise<number> {
      const rows = await q(
        `SELECT COALESCE(MAX(seq), -1) AS n FROM items WHERE tenant_id = ${TENANT} AND session_id = $1`,
        [sessionId],
      );
      return Number(rows[0]?.n ?? -1);
    },

    async goals(sessionIds) {
      const found = new Map<string, GoalRecord>();
      if (!sessionIds.length) return found;
      const rows = await q("SELECT * FROM session_goals WHERE session_id = ANY($1::text[])", [[...sessionIds]]);
      for (const row of rows) found.set(row.session_id as string, rowToGoal(row));
      return found;
    },

    async setGoal(writer, goal, notices = []) {
      await withSessionLock(writer, async (client) => {
        await insertItems(client, writer.sessionId, notices, writer.turnId);
        await client.query(
          `INSERT INTO session_goals(session_id, objective, status, floor, token_cap, tokens_used, active_ms,
                                     active_since, completion_note, cancel_note, governor, pause_reason,
                                     created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)
           ON CONFLICT (tenant_id, session_id) DO UPDATE SET
             objective = EXCLUDED.objective, status = EXCLUDED.status, floor = EXCLUDED.floor,
             token_cap = EXCLUDED.token_cap, tokens_used = EXCLUDED.tokens_used, active_ms = EXCLUDED.active_ms,
             active_since = EXCLUDED.active_since, completion_note = EXCLUDED.completion_note,
             cancel_note = EXCLUDED.cancel_note, governor = EXCLUDED.governor, pause_reason = EXCLUDED.pause_reason,
             created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at
           WHERE session_goals.status NOT IN ('complete', 'cancelled')
              OR session_goals.created_at IS DISTINCT FROM EXCLUDED.created_at`,
          [
            writer.sessionId,
            goal.objective,
            goal.status,
            goal.floor ? JSON.stringify(goal.floor) : null,
            goal.capTokens ?? null,
            Math.floor(goal.tokensUsed),
            goal.activeMs === undefined ? null : Math.round(goal.activeMs),
            goal.activeSince === undefined ? null : new Date(goal.activeSince),
            goal.completionNote ?? null,
            goal.cancelNote ?? null,
            goal.governor ? JSON.stringify(goal.governor) : null,
            goal.pauseReason ?? null,
            new Date(goal.createdAt),
            new Date(goal.updatedAt),
          ],
        );
      });
    },

    async appendDelivery(writer, item) {
      return withSessionLock(writer, async (client) => {
        const existing = await client.query(
          `SELECT 1 FROM items WHERE tenant_id = ${TENANT} AND session_id = $1
           AND ((turn_id = $2 AND kind = $3 AND variant IS NOT DISTINCT FROM $4
                 AND error_code IS NOT DISTINCT FROM $5)
                OR (kind = 'UserMessage' AND $3 = 'UserMessage'
                    AND external_id = $6)) LIMIT 1`,
          [
            writer.sessionId,
            writer.turnId,
            item.kind,
            item.variant ?? null,
            item.errorCode ?? null,
            item.externalId ?? null,
          ],
        );
        if (existing.rowCount) return false;
        await insertItems(client, writer.sessionId, [item], writer.turnId);
        return true;
      });
    },

    async userItemSeqs(ranges) {
      if (!ranges.length) return [];
      return (
        await q(
          `SELECT DISTINCT i.session_id, i.seq FROM items i
        JOIN (SELECT DISTINCT * FROM jsonb_to_recordset($1::jsonb)
              AS r("sessionId" text, "sinceSeq" bigint, "throughSeq" bigint)) wanted
          ON i.session_id = wanted."sessionId"
         AND i.seq BETWEEN wanted."sinceSeq" AND coalesce(wanted."throughSeq", 9223372036854775807)
        WHERE i.tenant_id = ${TENANT} AND i.kind IN ${USER_KINDS} AND ${transcriptItemPredicate("i")}`,
          [JSON.stringify(ranges)],
        )
      ).map((row) => ({ sessionId: row.session_id as string, seq: Number(row.seq) }));
    },

    async indexReports(tenant, sessionId, reports, signal) {
      await db.forTenant(tenant).q(
        `INSERT INTO merge_report_index(tenant_id, session_id, seq, digest, bytes, links)
         SELECT $1, $2, seq, digest, bytes, links FROM jsonb_to_recordset($3::jsonb)
           AS m(seq bigint, digest text, bytes integer, links text[]) ORDER BY seq ON CONFLICT DO NOTHING`,
        [tenant.id, sessionId, jsonbStringify(reports)],
        signal ? { signal } : undefined,
      );
    },
    getItems: (sessionId, opts) => readItems(sessionId, opts),
    async turnRoomSources(tenant, sessionId, turnId) {
      const id = normalizeTurnId(turnId);
      if (!id) return [];
      const rows = await db.forTenant(tenant).q(
        `SELECT body->'${ROOM_SOURCES_FIELD}' AS sources FROM items
         WHERE tenant_id = $1 AND session_id = $2 AND turn_id = $3::uuid
           AND kind IN ('UserMessage', 'ToolResult') AND NOT (body @> '{"overheard":true}')
           AND body ? '${ROOM_SOURCES_FIELD}' ORDER BY seq`,
        [tenant.id, sessionId, id],
      );
      return [
        ...new Set(
          rows.flatMap(({ sources }) =>
            Array.isArray(sources)
              ? sources.filter((source): source is string => typeof source === "string" && isRecallRoom(source))
              : [],
          ),
        ),
      ];
    },

    async getContextWindow(sessionId) {
      const [meta, rows] = await Promise.all([
        q(`SELECT count(*)::int AS total FROM items i WHERE i.tenant_id = ${TENANT} AND i.session_id = $1`, [
          sessionId,
        ]),
        q(
          `SELECT ${ITEM_FIELDS} FROM ${ITEM_FROM} WHERE i.tenant_id = ${TENANT} AND i.session_id = $1 AND i.seq >= ${RETAINED_FROM} ORDER BY i.seq`,
          [sessionId],
        ),
      ]);
      return { items: rows.map(rowToItem), totalItems: Number(meta[0]?.total ?? 0) };
    },

    async latestRosterItem(sessionId) {
      const [row] = await q(
        `SELECT ${ITEM_FIELDS} FROM ${ITEM_FROM} WHERE i.tenant_id = ${TENANT} AND i.session_id = $1
          AND i.kind IN ${USER_KINDS} AND i.body -> 'rosterSnapshot' IS NOT NULL AND i.seq >= ${RETAINED_FROM}
          ORDER BY i.seq DESC LIMIT 1`,
        [sessionId],
      );
      return row ? rowToItem(row) : undefined;
    },

    async screeningState(tenant, sessionId, includeSpeakers): Promise<SessionScreeningState> {
      const speakerExpr =
        "NULLIF(BTRIM(COALESCE(NULLIF(BTRIM(u.body ->> 'speakerId'), ''), CASE WHEN u.hidden IS DISTINCT FROM true OR NULLIF(BTRIM(u.body ->> 'name'), '') IS NOT NULL THEN u.author END)), '')";
      const latestCompaction = `SELECT c.seq, c.through_seq, c.kind, c.created_at, c.author, c.hidden, c.body
        FROM items c
        WHERE c.tenant_id = $1 AND c.session_id = $2
          AND c.kind = 'ContextCompaction'
          AND c.through_seq IS NOT NULL AND c.text IS NOT NULL
        ORDER BY c.seq DESC LIMIT 1`;
      const [screenedRows, labelRows] = await Promise.all([
        db.forTenant(tenant).q(
          `SELECT i.body -> 'screenedLabels' AS screened_labels
           FROM items i
           WHERE i.tenant_id = $1 AND i.session_id = $2
             AND (
               ${userTurn("i")}
               OR i.kind = 'AgentMessage'
             )
             AND i.body ? 'screenedLabels'
           ORDER BY i.seq DESC LIMIT 1`,
          [tenant.id, sessionId],
        ),
        db.forTenant(tenant).q(
          `WITH compaction AS (${latestCompaction}),
           window_items AS (
             SELECT i.kind, i.created_at, i.author, i.hidden, i.body
             FROM items i
             WHERE i.tenant_id = $1 AND i.session_id = $2
               AND i.seq >= COALESCE((SELECT through_seq + 1 FROM compaction), 0)
               AND ${userTurn("i")}
               AND NOT (i.body @> '{"slackReplyReceipt":true}')
             UNION ALL
             SELECT c.kind, c.created_at, c.author, c.hidden, c.body
             FROM compaction c
           )
           SELECT DISTINCT 'speaker'::text AS kind, speaker_id AS id, NULL::text AS owner_id, name AS label, NULL::double precision AS last_user_at
           FROM (
             SELECT ${speakerExpr} AS speaker_id, NULLIF(BTRIM(u.body ->> 'name'), '') AS name
             FROM window_items u
             WHERE $3::boolean AND u.kind <> 'ContextCompaction'
             UNION ALL
             SELECT NULLIF(BTRIM(s ->> 'id'), ''), NULLIF(BTRIM(s ->> 'name'), '')
             FROM window_items u,
               LATERAL jsonb_array_elements(
                 CASE WHEN jsonb_typeof(u.body -> 'environmentLabels' -> 'speakers') = 'array'
                   THEN u.body -> 'environmentLabels' -> 'speakers'
                   ELSE '[]'::jsonb
                 END
               ) AS s
           ) speakers
           WHERE speaker_id IS NOT NULL AND name IS NOT NULL
           UNION ALL
           SELECT DISTINCT 'credential'::text AS kind,
             NULLIF(BTRIM(c ->> 'id'), '') AS id,
             NULLIF(BTRIM(c ->> 'ownerId'), '') AS owner_id,
             NULLIF(BTRIM(c ->> 'label'), '') AS label,
             NULL::double precision AS last_user_at
           FROM window_items u,
             LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(u.body -> 'environmentLabels' -> 'credentials') = 'array'
                 THEN u.body -> 'environmentLabels' -> 'credentials'
                 ELSE '[]'::jsonb
               END
             ) AS c
           WHERE NULLIF(BTRIM(c ->> 'id'), '') IS NOT NULL
             AND NULLIF(BTRIM(c ->> 'ownerId'), '') IS NOT NULL
             AND NULLIF(BTRIM(c ->> 'label'), '') IS NOT NULL
           UNION ALL
           SELECT 'meta'::text AS kind, NULL::text, NULL::text, NULL::text,
             MAX(
               CASE
                 WHEN u.kind <> 'ContextCompaction' THEN ${msOf("u.created_at")}
                 WHEN jsonb_typeof(u.body -> 'lastUserAt') = 'number' THEN (u.body ->> 'lastUserAt')::double precision
               END
             ) AS last_user_at
           FROM window_items u`,
          [tenant.id, sessionId, includeSpeakers],
        ),
      ]);
      const speakers: Array<{ id: string; name: string }> = [];
      const credentials: Array<{ id: string; ownerId: string; label: string }> = [];
      let lastUserAt: number | undefined;
      for (const row of labelRows) {
        if (row.kind === "speaker") speakers.push({ id: row.id as string, name: row.label as string });
        else if (row.kind === "credential")
          credentials.push({ id: row.id as string, ownerId: row.owner_id as string, label: row.label as string });
        else if (row.kind === "meta" && row.last_user_at != null) lastUserAt = Number(row.last_user_at);
      }
      const raw = screenedRows[0]?.screened_labels;
      return {
        speakers,
        credentials,
        ...(raw && typeof raw === "object" ? { screened: raw as ScreenedLabels } : {}),
        ...(lastUserAt !== undefined ? { lastUserAt } : {}),
      };
    },

    async getItem(sessionId, seq): Promise<Item | undefined> {
      const rows = await q(
        `SELECT ${ITEM_FIELDS} FROM ${ITEM_FROM} WHERE i.tenant_id = ${TENANT} AND i.session_id = $1 AND i.seq = $2`,
        [sessionId, seq],
      );
      return rows[0] ? rowToItem(rows[0]) : undefined;
    },

    async latestVisiblePromptAt(sessionId, principalId) {
      const rows = await q(
        `SELECT ${msOf("i.created_at")} AS at FROM items i
         WHERE i.tenant_id = ${TENANT} AND i.session_id = $1
           AND EXISTS (SELECT 1 FROM participants p WHERE p.session_id = i.session_id AND p.principal_id = ANY($2::text[]))
           AND i.kind IN ('UserMessage', 'SteeringMessage') AND i.hidden IS DISTINCT FROM true
           AND NOT (i.body @> '{"overheard":true}')
           AND (i.body->>'speakerId' IS NOT NULL OR i.body @> '{"slackReplyReceipt":true}'
             OR (i.kind = 'SteeringMessage' AND i.author IS NOT NULL))
           AND ${transcriptItemPredicate("i")}
         ORDER BY i.seq DESC LIMIT 1`,
        [sessionId, rosterIds(principalId)],
      );
      return rows[0] ? Number(rows[0].at) : undefined;
    },

    visibleItems: (sessionId, principalId, opts) => readItems(sessionId, opts, principalId),

    async visibleItemsMany(sessionIds, principalId, limit, opts) {
      const bySession = new Map<string, Item[]>();
      const uniqueIds = [...new Set(sessionIds)];
      if (!uniqueIds.length || limit <= 0) return bySession;
      const rows = await q(
        `SELECT ${ITEM_FIELDS}
           FROM (
             SELECT s.id FROM unnest($1::text[]) AS s(id)
              WHERE EXISTS (
                SELECT 1 FROM participants p
                 WHERE p.session_id = s.id AND p.principal_id = ANY($2::text[])
              )
           ) allowed
           CROSS JOIN LATERAL (
             SELECT * FROM items item
              WHERE item.tenant_id = ${TENANT} AND item.session_id = allowed.id
                ${opts?.transcript ? `AND ${transcriptItemPredicate("item")}` : ""}
              ORDER BY item.seq DESC
              LIMIT $3
           ) i
          ORDER BY i.session_id, i.seq ASC`,
        [uniqueIds, rosterIds(principalId), limit],
      );
      for (const row of rows) {
        const item = rowToItem(row);
        const list = bySession.get(item.sessionId);
        if (list) list.push(item);
        else bySession.set(item.sessionId, [item]);
      }
      return bySession;
    },

    async recentPrompts(tenant, principalIds, limit) {
      const rows = await db.forTenant(tenant).q(
        `SELECT p.text, reply.text AS replied_to
           FROM (
             SELECT i.tenant_id, i.session_id, i.created_at, COALESCE(i.body->>'display', i.text) AS text
               FROM items i
               JOIN sessions s ON s.id = i.session_id AND s.origin = 'conversation'
              WHERE i.tenant_id = $1 AND i.author = ANY($2::text[]) AND ${authoredUserTurn("i")}
                AND i.body->>'speakerId' = i.author AND i.hidden IS DISTINCT FROM true
              ORDER BY i.created_at DESC LIMIT $3
           ) p
           LEFT JOIN LATERAL (
             SELECT a.text FROM items a
              WHERE a.tenant_id = p.tenant_id AND a.session_id = p.session_id AND a.kind = 'AgentMessage'
                AND a.variant IS NULL AND a.hidden IS DISTINCT FROM true AND a.created_at < p.created_at
              ORDER BY a.created_at DESC LIMIT 1
           ) reply ON true
          ORDER BY p.created_at DESC`,
        [tenant.id, principalIds, limit],
      );
      return rows.map((r) => ({ text: String(r.text ?? ""), repliedTo: (r.replied_to as string | null) ?? null }));
    },
  };
}
