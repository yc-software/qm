import type { PgPool, PgQueryOptions, Rows } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { isObj } from "../util/objects.ts";
import { jsonbStringify } from "../util/text.ts";
import { type Item, msOf, ROOM_SOURCES_FIELD } from "./items.ts";
import type { GetItemsOptions, SessionStore, TranscriptItem } from "./session-store.ts";

function historyFields(indexed: boolean) {
  return `i.session_id, i.seq, i.turn_id AS "turnId", i.kind, i.author, i.call_id AS "callId",
    ${indexed ? "CASE WHEN i.kind = 'AgentMessage' THEN COALESCE(m.digest, i.text) ELSE i.text END" : "i.text"} AS text,
    i.variant, i.is_error AS "isError", i.hidden, i.external_id AS "externalId", i.target_seq AS "targetSeq",
    CASE i.kind
      WHEN 'AgentMessage' THEN jsonb_build_object('hidden', i.body->'hidden',
        'files', CASE WHEN i.variant = 'files_delivered' THEN i.body->'files' END)
      WHEN 'ToolCall' THEN jsonb_build_object('hidden', i.body->'hidden', 'action', i.body->'action', 'text', ${indexed ? "COALESCE(to_jsonb(m.digest), i.body->'text')" : "i.body->'text'"})
      ELSE i.body - 'wire' - '${ROOM_SOURCES_FIELD}' END AS body, ${msOf("i.created_at")} AS created_at`;
}
const HISTORY_FIELDS = historyFields(false);
const REPORT_FIELDS = `i.session_id, i.seq, i.kind, i.hidden, i.variant, ${msOf("i.created_at")} AS created_at,
  CASE WHEN i.kind = 'AgentMessage' THEN i.text END AS text,
  jsonb_build_object('hidden', i.body->'hidden', 'action', i.body->'action',
    'text', CASE WHEN i.kind = 'ToolCall' THEN i.body->'text' END) AS body`;
const POST_RECEIPT = `, CASE WHEN i.kind = 'ToolCall' THEN (
  SELECT to_jsonb(receipt) FROM (
    SELECT r.session_id, r.seq, r.turn_id AS "turnId", r.kind, r.call_id AS "callId", r.is_error AS "isError", r.hidden,
      jsonb_build_object('ok', r.body->'ok', 'files', r.body->'files', 'hidden', r.body->'hidden') AS body,
      ${msOf("r.created_at")} AS created_at FROM items r
    WHERE r.tenant_id = i.tenant_id AND r.session_id = i.session_id AND r.kind = 'ToolResult'
      AND md5(r.call_id) = md5(i.call_id) AND r.call_id = i.call_id
      AND r.turn_id IS NOT DISTINCT FROM i.turn_id AND r.seq > i.seq
    ORDER BY r.seq LIMIT 1
  ) receipt) END AS post_receipt`;
const INDEXED_FIELDS = `${historyFields(true)}, m.digest, m.bytes, m.links`;
const INDEXED_JOIN = `LEFT JOIN LATERAL (SELECT digest, bytes, links FROM merge_report_index r
  WHERE r.tenant_id = i.tenant_id AND r.session_id = i.session_id AND r.seq = i.seq LIMIT 1) m ON true`;

export type ItemQuery = (
  tenant: Tenant | undefined,
  sql: string,
  params: unknown[],
  options: PgQueryOptions,
) => Promise<Rows>;

interface MergeHistoryStore extends Pick<SessionStore, "indexReports"> {
  readHistory(opts: GetItemsOptions, where: string, params: unknown[]): Promise<TranscriptItem[]>;
}

export function createMergeHistoryStore(
  db: PgPool,
  query: ItemQuery,
  itemFields: string,
  rowToItem: (row: Record<string, unknown>) => Item,
): MergeHistoryStore {
  async function readHistory(opts: GetItemsOptions, where: string, params: unknown[]): Promise<TranscriptItem[]> {
    const history = opts.historyPage;
    const index = history?.compact && !opts.seqs && opts.messagesOnly === "chat" ? history.index : undefined;
    const compactFields = index ? INDEXED_FIELDS : HISTORY_FIELDS;
    const fields =
      history?.compact && opts.seqs && opts.messagesOnly === "chat"
        ? REPORT_FIELDS
        : (history?.compact ? compactFields : itemFields) + (opts.messagesOnly === "chat" ? POST_RECEIPT : "");
    let sql = `SELECT ${fields} FROM items i ${index ? INDEXED_JOIN : ""} ${where}`;
    if (history) {
      if (opts.limit === undefined) throw new Error("history pages require a row limit");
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
    const rows = await query(index?.tenant, sql, params, {
      ...(history && { jit: false }),
      ...(opts.signal && { signal: opts.signal }),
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
    const clear = items.findLastIndex((i) => i.kind === "ContextCompaction");
    if (clear >= 0) return items.slice(clear + 1);
    history?.onPage(Number(rows.at(-1)?.page_bytes ?? 0), rows[0]?.overflow === true);
    return items;
  }

  return {
    readHistory,
    async indexReports(tenant, sessionId, reports, signal) {
      await db.forTenant(tenant).q(
        `INSERT INTO merge_report_index(tenant_id, session_id, seq, digest, bytes, links)
         SELECT $1, $2, seq, digest, bytes, links FROM jsonb_to_recordset($3::jsonb)
           AS m(seq bigint, digest text, bytes integer, links text[]) ORDER BY seq ON CONFLICT DO NOTHING`,
        [tenant.id, sessionId, jsonbStringify(reports)],
        signal ? { signal } : undefined,
      );
    },
  };
}
