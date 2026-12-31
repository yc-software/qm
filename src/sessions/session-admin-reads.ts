import type { PgPool } from "../persistence/pg-pool.ts";
import { conversationSource } from "../../plugins/chassis/src/client-surface.ts";
import type { ScopeId, Session } from "../types.ts";
import type {
  ComputerToolCall,
  ScopeActivity,
  SessionOrigin,
  SessionOriginFilter,
  SessionPage,
  SessionStore,
  SessionSummary,
} from "./session-store.ts";
import { msOf, TENANT, tsOf } from "./items.ts";

const TOOL_RESULT_TAIL_CHARS = 4000;

export function distinctKeys(table: "participants" | "sessions"): string {
  const key = table === "participants" ? "principal_id" : "scope_id";
  return `WITH RECURSIVE keys(id) AS (
    (SELECT ${key} FROM ${table} WHERE tenant_id = ${TENANT} ORDER BY ${key} LIMIT 1)
    UNION ALL
    SELECT next.id FROM keys CROSS JOIN LATERAL (
      SELECT ${key} AS id FROM ${table} WHERE tenant_id = (SELECT ${TENANT}) AND ${key} > keys.id ORDER BY ${key} LIMIT 1
    ) next
  )`;
}

const ADMIN_READ_TIMEOUT_MS = 10_000;
const lastActivityExpr = (col: string): string => `COALESCE(${col}.last_activity, ${col}.created_at)`;
const isBackground = (alias: string): string => `${alias}.origin <> 'conversation'`;
const hasOrigin = (alias: string, origin: SessionOrigin): string => `${alias}.origin = '${origin}'`;
const originFilterClause = (alias: string, origin: SessionOriginFilter): string =>
  origin === "other_background" ? `${alias}.origin NOT IN ('conversation', 'cron')` : hasOrigin(alias, origin);

export function createSessionAdminReads(
  q: PgPool["q"],
): Pick<
  SessionStore,
  "countSessions" | "scopeSessionSummaries" | "scopeConversationCount" | "scopeActivity" | "toolCallsOnComputer"
> {
  return {
    async countSessions(): Promise<number> {
      const rows = await q(`SELECT sessions AS n FROM session_counts WHERE tenant_id = ${TENANT}`);
      return Number(rows[0]?.n ?? 0);
    },

    async scopeSessionSummaries(scope, orgWide, page: SessionPage): Promise<SessionSummary[]> {
      const options = { timeoutMs: ADMIN_READ_TIMEOUT_MS, ...(page.signal ? { signal: page.signal } : {}) };
      const params: unknown[] = [orgWide, scope];
      let categoryClause = "";
      if (page.category === "background") categoryClause = ` AND ${isBackground("s")}`;
      else if (page.category) categoryClause = ` AND NOT ${isBackground("s")}`;
      const originClause = page.origin ? ` AND ${originFilterClause("s", page.origin)}` : "";
      let cronClause = "";
      if (page.cronId) {
        params.push(page.cronId);
        cronClause = ` AND s.origin_id = $${params.length}`;
      }
      let keysetClause = "";
      if (page.before) {
        params.push(page.before.lastActivity, page.before.id);
        keysetClause = ` AND (${lastActivityExpr("s")}, s.id) < ($${params.length - 1}::bigint, $${params.length}::text)`;
      }
      params.push(page.limit);
      const rows = await q(
        `SELECT s.id, s.type, s.scope_id, s.thread_ref, s.surface, s.origin, s.created_at, s.messages, s.turns,
                ${lastActivityExpr("s")} AS last_activity, s.first_user_preview, s.last_user_preview, s.title,
                s.first_user_source
           FROM sessions s
          WHERE NOT s.ephemeral AND ($1::boolean OR s.scope_id = $2)${categoryClause}${originClause}${cronClause}${keysetClause}
          ORDER BY ${lastActivityExpr("s")} DESC, s.id DESC
          LIMIT $${params.length}`,
        params,
        options,
      );
      return rows.map((r) => {
        const source = conversationSource(r.first_user_source, r.surface as string | null);
        return {
          id: r.id as string,
          type: r.type as Session["type"],
          origin: r.origin as SessionOrigin,
          scopeId: r.scope_id as Session["scopeId"],
          threadRef: r.thread_ref as Session["threadRef"],
          ...(source ? { source } : {}),
          turns: Number(r.turns ?? 0),
          messages: Number(r.messages ?? 0),
          lastActivity: Number(r.last_activity),
          createdAt: Number(r.created_at),
          firstMessage: ((r.first_user_preview ?? r.title ?? "") as string).trim(),
          lastMessage: (r.last_user_preview as string | null) ?? "",
        };
      });
    },

    async scopeConversationCount(scope): Promise<number> {
      const rows = await q(
        "SELECT COUNT(*) AS n FROM sessions WHERE NOT ephemeral AND scope_id = $1 AND origin = 'conversation'",
        [scope],
      );
      return Number(rows[0]?.n ?? 0);
    },

    async toolCallsOnComputer(scope, sandboxId, since): Promise<ComputerToolCall[]> {
      const rows = await q(
        `SELECT c.session_id, s.title, ${msOf("c.created_at")} AS at, c.tool,
                c.body->>'command' AS command, c.body->>'action' AS action, c.body->>'path' AS path,
                c.body->>'purpose' AS purpose, r.body->'code' AS code, r.body->'timedOut' AS timed_out,
                right(r.text, ${TOOL_RESULT_TAIL_CHARS}) AS result, COALESCE(r.is_error, false) AS is_error
         FROM sessions s
         JOIN items c ON c.tenant_id = s.tenant_id AND c.session_id = s.id AND c.kind = 'ToolCall'
           AND c.created_at >= ${tsOf("$3")} AND c.body->>'sandbox_id' = $2
         LEFT JOIN items r ON r.tenant_id = c.tenant_id AND r.session_id = c.session_id AND r.kind = 'ToolResult'
           AND md5(r.call_id) = md5(c.call_id) AND r.call_id = c.call_id
         WHERE s.tenant_id = ${TENANT} AND s.scope_id = $1 AND ${lastActivityExpr("s")} >= $3
         ORDER BY c.created_at, c.session_id, c.seq`,
        [scope, sandboxId, since],
        { timeoutMs: ADMIN_READ_TIMEOUT_MS },
      );
      return rows.map((row) => ({
        sessionId: row.session_id as string,
        title: (row.title as string | null) ?? null,
        at: Number(row.at),
        tool: row.tool as string,
        command: (row.command as string | null) ?? null,
        action: (row.action as string | null) ?? null,
        path: (row.path as string | null) ?? null,
        purpose: (row.purpose as string | null) ?? null,
        code: typeof row.code === "number" ? row.code : null,
        timedOut: row.timed_out === true,
        result: (row.result as string | null) ?? null,
        isError: row.is_error === true,
      }));
    },

    async scopeActivity(): Promise<ScopeActivity[]> {
      const rows = await q(
        `SELECT scope_id,
                COUNT(*) FILTER (WHERE origin = 'conversation') AS conversations,
                COUNT(*) FILTER (WHERE origin = 'cron') AS crons,
                COUNT(*) FILTER (WHERE origin NOT IN ('conversation', 'cron')) AS background,
                MAX(${lastActivityExpr("sessions")}) AS last_activity
           FROM sessions
          WHERE NOT ephemeral
          GROUP BY scope_id`,
        [],
        { timeoutMs: ADMIN_READ_TIMEOUT_MS },
      );
      return rows.map((r) => ({
        scopeId: r.scope_id as ScopeId,
        conversations: Number(r.conversations),
        crons: Number(r.crons),
        background: Number(r.background),
        lastActivity: Number(r.last_activity),
      }));
    },
  };
}
