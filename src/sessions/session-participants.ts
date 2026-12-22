import { distinctKeys } from "./session-admin-reads.ts";
import { hasAllPeople, rosterIds } from "../directory/person.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { likeContains } from "../persistence/like.ts";
import { jsonbStringify } from "../util/text.ts";
import { canonicalScopeId, personalScope, type ScopeId, type Session } from "../types.ts";
import { mainChatThreadRef, PERSONAL_BOT, SHARED_BOT } from "../../plugins/chassis/src/main-chat.ts";
import type {
  Participant,
  ParticipantPage,
  ParticipantPageQuery,
  ParticipantScope,
  ReplyNotificationClaim,
  SessionStore,
} from "./session-store.ts";
import { AGENT_REPLY_ITEM, msOf, TENANT, USER_KINDS, userTurn } from "./items.ts";
import {
  BOT_VISIBLE,
  LIST_COLUMNS,
  NOT_AUTOMATION_SURFACE,
  NOT_SUBAGENT_THREAD_SQL,
  OWN_CHAT,
  PARTICIPANT_SESSION_COLUMNS,
  rowToParticipantSession,
  USER_ACTIVITY,
} from "./session-rows.ts";

const inRoster = (column: string, param: string): string => `${column} = ANY(${param}::text[])`;
const COMPANION_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const SEES_ITEMS = "COALESCE(s.messages, 0) > 0";
export const LISTED_SIDE_CHAT = "(s.side_chat IS NULL OR s.side_chat->>'expanded' = 'true')";
const HAS_CONTENT = `(NULLIF(btrim(COALESCE(p.title, s.title)), '') IS NOT NULL OR ${SEES_ITEMS})`;
export const preferredParticipant = (alias: string, param: string): string =>
  `NOT EXISTS (
     SELECT 1 FROM participants p2
      WHERE p2.session_id = ${alias}.session_id
        AND ${inRoster("p2.principal_id", param)}
        AND array_position(${param}::text[], p2.principal_id) < array_position(${param}::text[], ${alias}.principal_id)
   )`;
const listedChat = (people: string): string[] => [
  inRoster("p.principal_id", people),
  preferredParticipant("p", people),
  OWN_CHAT("s"),
  LISTED_SIDE_CHAT,
  HAS_CONTENT,
];
const BOT_KEY = `COALESCE(s.persona_id, CASE WHEN s.type = 'dm' THEN '${PERSONAL_BOT}' ELSE '${SHARED_BOT}' END) AS bot`;
const PINNABLE_SESSION_SQL = `NOT s.ephemeral AND s.parent_session_id IS NULL AND ${NOT_SUBAGENT_THREAD_SQL("s")}`;

const participantViewColumns = (
  columns: string,
  pinScopeParam: string,
  people: string,
  tenantExpr: string = TENANT,
): string =>
  `${columns}, p.title AS p_title, p.archived AS p_archived,
          EXISTS (SELECT 1 FROM pinned_sessions pp WHERE pp.tenant_id = ${tenantExpr} AND pp.scope_id = ${pinScopeParam} AND pp.session_id = s.id) AS p_pinned,
          p.color AS p_color, p.read_at AS p_read_at,
          (SELECT count(*) FROM items m
            WHERE m.tenant_id = ${tenantExpr} AND m.session_id = s.id AND m.body ? 'mentions' AND m.kind IN ${USER_KINDS}
              AND m.created_at > to_timestamp(COALESCE(p.read_at, 0) / 1000.0)
              AND m.body->'mentions' ?| ${people}::text[]) AS p_mentions,
          (SELECT ${msOf("MAX(e.created_at)")} FROM items e
            WHERE e.tenant_id = ${tenantExpr} AND e.session_id = s.id AND ${AGENT_REPLY_ITEM("e")}) AS agent_last_reply,
          ${USER_ACTIVITY} AS user_last_activity,
          ${SEES_ITEMS} AS has_entries`;

export const participantSessionsSql = (
  extraWhere: string,
  columns = PARTICIPANT_SESSION_COLUMNS,
  pinScopeParam = "$2",
  people = "$1",
): string =>
  `SELECT ${participantViewColumns(columns, pinScopeParam, people)}
     FROM sessions s
     JOIN participants p ON p.session_id = s.id
    WHERE ${inRoster("p.principal_id", people)}
      AND ${preferredParticipant("p", people)}${extraWhere}`;

export async function filterSessionsByParticipants<T extends { id: string }>(
  sessions: Pick<SessionStore, "participantsOfMany">,
  candidates: readonly T[],
  memberIds: readonly string[],
  exemptSessionId?: string,
): Promise<T[]> {
  if (!candidates.length || !memberIds.length) return [];
  const check = exemptSessionId ? candidates.filter((session) => session.id !== exemptSessionId) : candidates;
  if (!check.length) return [...candidates];
  const bySession = await sessions.participantsOfMany(check.map((session) => session.id));
  return candidates.filter(
    (session) => session.id === exemptSessionId || hasAllPeople(bySession.get(session.id) ?? [], memberIds),
  );
}

export function createSessionParticipants(
  q: PgPool["q"],
  forTenant: PgPool["forTenant"],
): Pick<
  SessionStore,
  | "addParticipant"
  | "addParticipants"
  | "removeParticipant"
  | "removeParticipants"
  | "listByParticipant"
  | "participantScopes"
  | "listParticipantPage"
  | "botOverviewIds"
  | "getForParticipant"
  | "getForParticipants"
  | "updateParticipantView"
  | "pinSession"
  | "unpinSession"
  | "listPinnedSessions"
  | "listParticipants"
  | "distinctParticipants"
  | "participantsOf"
  | "participantsOfMany"
  | "companionsOf"
  | "claimReplyNotifications"
> {
  const participantSessions: SessionStore["listByParticipant"] = async (principalId, opts) => {
    const limit = opts?.limit === undefined ? undefined : Math.max(0, Math.floor(opts.limit));
    const params: unknown[] = [rosterIds(principalId), personalScope(principalId)];
    const scopeFilter = opts?.scopeId ? ` AND s.scope_id = $${params.push(opts.scopeId)}` : "";
    const limitClause =
      limit === undefined
        ? ""
        : ` ORDER BY COALESCE(s.last_activity, s.created_at) DESC, s.id LIMIT $${params.push(limit)}`;
    const rows = await q(
      participantSessionsSql(
        ` AND NOT s.ephemeral AND ${NOT_AUTOMATION_SURFACE("s")}${BOT_VISIBLE(opts?.botActor)}${scopeFilter}`,
        LIST_COLUMNS,
      ) + limitClause,
      params,
    );
    return rows.map((row) => rowToParticipantSession(opts?.shared ? { ...row, p_title: null } : row));
  };
  const participantScopes = async (principalId: string): Promise<ParticipantScope[]> => {
    const rows = await q(
      `SELECT s.scope_id, MAX(s.channel_name) AS channel_name,
              COUNT(*) FILTER (WHERE s.has_content) AS session_count,
              MAX(s.activity) FILTER (WHERE s.has_content) AS last_activity
         FROM participants p
        CROSS JOIN LATERAL (
          SELECT s.scope_id, s.channel_name, ${USER_ACTIVITY} AS activity, ${HAS_CONTENT} AS has_content
            FROM sessions s WHERE s.tenant_id = p.tenant_id AND s.id = p.session_id AND NOT s.ephemeral AND ${NOT_AUTOMATION_SURFACE("s")} OFFSET 0
        ) s
        WHERE ${inRoster("p.principal_id", "$1")}
          AND ${preferredParticipant("p", "$1")}
        GROUP BY s.scope_id`,
      [rosterIds(principalId)],
    );
    return rows.map((r) => ({
      scopeId: r.scope_id as ScopeId,
      ...(r.channel_name != null ? { channelName: r.channel_name as string } : {}),
      sessionCount: Number(r.session_count),
      lastActivityAt: r.last_activity == null ? null : Number(r.last_activity),
    }));
  };
  const participantPage = async (principalId: string, query: ParticipantPageQuery): Promise<ParticipantPage> => {
    const ownScope = personalScope(principalId);
    const params: unknown[] = [rosterIds(principalId)];
    const where = listedChat("$1");
    const param = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    where.push(query.archived === true ? "p.archived" : "NOT p.archived");
    if (query.pinned === true) where.push(`ps.tenant_id = ${TENANT} AND ps.scope_id = ${param(ownScope)}`);
    else if (query.pinned === false)
      where.push(
        `NOT EXISTS (SELECT 1 FROM pinned_sessions ps WHERE ps.tenant_id = ${TENANT} AND ps.scope_id = ${param(ownScope)} AND ps.session_id = p.session_id)`,
      );
    if (query.surface !== undefined) where.push(`s.surface = ${param(query.surface)}`);
    if (query.scopeId !== undefined) where.push(`s.scope_id = ${param(query.scopeId)}`);
    if (query.bot === PERSONAL_BOT) where.push("s.persona_id IS NULL AND s.type = 'dm'");
    else if (query.bot === SHARED_BOT) where.push("s.persona_id IS NULL AND s.type <> 'dm'");
    else if (query.bot !== undefined) where.push(`s.persona_id = ${param(query.bot)}`);
    if (query.meeting === true)
      where.push(`EXISTS (SELECT 1 FROM meetings m WHERE m.tenant_id = ${TENANT} AND m.session_id = p.session_id)`);
    if (query.sessionIds !== undefined) where.push(`p.session_id = ANY(${param([...query.sessionIds])}::text[])`);
    if (query.titleQuery?.trim()) {
      const pattern = param(likeContains(query.titleQuery.trim()));
      where.push(`(COALESCE(p.title, s.title) ILIKE ${pattern} OR s.channel_name ILIKE ${pattern})`);
    }
    if (query.before)
      where.push(`(${USER_ACTIVITY}, s.id) < (${param(query.before.activity)}::bigint, ${param(query.before.id)})`);
    const limit = Math.max(1, Math.min(Math.floor(query.limit), 200));
    const narrowedByParticipant =
      query.archived === true ||
      query.meeting === true ||
      query.sessionIds !== undefined ||
      Boolean(query.titleQuery?.trim());
    const fromClause =
      query.pinned === true
        ? "pinned_sessions ps JOIN participants p ON p.session_id = ps.session_id JOIN sessions s ON s.id = ps.session_id"
        : `participants p ${
            query.scopeId === undefined && narrowedByParticipant
              ? "CROSS JOIN LATERAL (SELECT * FROM sessions WHERE tenant_id = p.tenant_id AND id = p.session_id OFFSET 0) s"
              : "JOIN sessions s ON s.id = p.session_id"
          }`;
    const page = await q(
      `SELECT s.id, ${USER_ACTIVITY} AS activity
         FROM ${fromClause}
        WHERE ${where.join(" AND ")}
        ORDER BY ${USER_ACTIVITY} DESC, s.id DESC
        LIMIT ${param(limit + 1)}`,
      params,
    );
    const more = page.length > limit;
    const ids = page.slice(0, limit).map((row) => row.id as string);
    if (!ids.length) return { sessions: [], next: null };
    const rows = await q(participantSessionsSql(" AND s.id = ANY($3::text[])", LIST_COLUMNS), [
      rosterIds(principalId),
      ownScope,
      ids,
    ]);
    const byId = new Map(rows.map((row) => [row.id as string, rowToParticipantSession(row)]));
    const last = page[limit - 1];
    return {
      sessions: ids.flatMap((id) => byId.get(id) ?? []),
      next: more && last ? { activity: Number(last.activity), id: last.id as string } : null,
    };
  };
  const botOverviewIds: SessionStore["botOverviewIds"] = async (tenant, principalId, query) => {
    const params: unknown[] = [
      tenant.id,
      rosterIds(principalId),
      personalScope(principalId),
      mainChatThreadRef(principalId, ""),
    ];
    const surface = query.surface === undefined ? "" : ` AND s.surface = $${params.push(query.surface)}`;
    const rows = await forTenant(tenant).q(
      `SELECT DISTINCT ON (c.bot, k.kind) c.id
         FROM (
           SELECT ${participantViewColumns(`s.id, s.thread_ref, s.type, s.scope_id, ${BOT_KEY}`, "$3", "$2", "$1")}
             FROM participants p JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id
            WHERE p.tenant_id = $1 AND ${listedChat("$2").join(" AND ")} AND NOT p.archived${surface}
         ) c
        CROSS JOIN LATERAL (VALUES
          ('latest', true),
          ('unread', (starts_with(c.thread_ref, 'web:') AND c.agent_last_reply > COALESCE(c.p_read_at, 0)) OR c.p_mentions > 0),
          ('main', c.thread_ref = $4 || c.bot AND c.type = 'dm' AND c.scope_id = $3)
        ) k(kind, hit)
        WHERE k.hit
        ORDER BY c.bot, k.kind, c.user_last_activity DESC, c.id DESC`,
      params,
    );
    return [...new Set(rows.map((row) => row.id as string))];
  };
  const participantSessionRows = async (
    pairs: readonly { principalId: string; sessionId: string }[],
  ): Promise<Array<Record<string, unknown> | undefined>> => {
    if (!pairs.length) return [];
    const rows = await q(
      `SELECT h.i AS pair_index, x.*
         FROM jsonb_to_recordset($1::jsonb) AS h(i int, session_id text, ids text[], scope text)
        CROSS JOIN LATERAL (${participantSessionsSql(" AND s.id = h.session_id", undefined, "h.scope", "h.ids")} LIMIT 1) x`,
      [
        jsonbStringify(
          pairs.map(({ principalId, sessionId }, i) => ({
            i,
            session_id: sessionId,
            ids: rosterIds(principalId),
            scope: personalScope(principalId),
          })),
        ),
      ],
    );
    const byPair = new Map(rows.map((row) => [Number(row.pair_index), row]));
    return pairs.map((_, i) => byPair.get(i));
  };
  const participantSession = async (
    sessionId: string,
    principalId: string,
    opts?: { shared?: boolean },
  ): Promise<Session | null> => {
    const [row] = await participantSessionRows([{ principalId, sessionId }]);
    return row ? rowToParticipantSession(opts?.shared ? { ...row, p_title: null } : row) : null;
  };
  const participantsOfMany: SessionStore["participantsOfMany"] = async (sessionIds) => {
    const ids = [...new Set(sessionIds)];
    const bySession = new Map<string, string[]>();
    if (!ids.length) return bySession;
    const rows = await q("SELECT session_id, principal_id FROM participants WHERE session_id = ANY($1::text[])", [ids]);
    for (const r of rows) {
      const id = r.session_id as string;
      const list = bySession.get(id);
      if (list) list.push(r.principal_id as string);
      else bySession.set(id, [r.principal_id as string]);
    }
    return bySession;
  };

  const insertParticipants = async (
    sessionIds: readonly string[],
    principalIds: readonly string[],
    title?: string,
  ): Promise<void> => {
    const uniqueSessions = [...new Set(sessionIds)];
    const uniquePrincipals = [...new Set(principalIds)];
    if (!uniqueSessions.length || !uniquePrincipals.length) return;
    await q(
      `INSERT INTO participants(session_id, principal_id, title)
       SELECT sid, pid, $3 FROM unnest($1::text[]) AS sid CROSS JOIN unnest($2::text[]) AS pid
       ON CONFLICT (tenant_id, session_id, principal_id) DO UPDATE SET title = EXCLUDED.title WHERE EXCLUDED.title IS NOT NULL`,
      [uniqueSessions, uniquePrincipals, title ?? null],
    );
  };

  const deleteParticipants = async (
    sessionIds: readonly string[],
    principalIds: readonly string[],
    tenant?: Tenant,
  ): Promise<void> => {
    const uniqueSessions = [...new Set(sessionIds)];
    const ids = [...new Set(principalIds.flatMap(rosterIds))];
    const scopes = [...new Set(principalIds.map((id) => personalScope(id)))];
    if (!uniqueSessions.length || !ids.length) return;
    const params: unknown[] = [uniqueSessions, ids, scopes];
    const tenantClause = tenant ? `tenant_id = $${params.push(tenant.id)} AND ` : "";
    const sql = `WITH removed AS (
         DELETE FROM participants WHERE ${tenantClause}session_id = ANY($1::text[]) AND ${inRoster("principal_id", "$2")}
       )
       DELETE FROM pinned_sessions WHERE ${tenantClause}session_id = ANY($1::text[]) AND scope_id = ANY($3::text[])`;
    await (tenant ? forTenant(tenant).q(sql, params) : q(sql, params));
  };

  return {
    listByParticipant: participantSessions,
    participantScopes,
    listParticipantPage: participantPage,
    botOverviewIds,
    getForParticipant: participantSession,

    getForParticipants: async (pairs) =>
      (await participantSessionRows(pairs)).map((row) => (row ? rowToParticipantSession(row) : null)),
    addParticipant: (sessionId, principalId, title) => insertParticipants([sessionId], [principalId], title),
    addParticipants: insertParticipants,
    removeParticipant: (sessionId, principalId) => deleteParticipants([sessionId], [principalId]),
    removeParticipants: deleteParticipants,

    async updateParticipantView(sessionId, principalId, patch): Promise<void> {
      if (patch.title !== undefined) {
        await q(`UPDATE participants SET title = $3 WHERE session_id = $1 AND ${inRoster("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.title,
        ]);
      }
      if (patch.archived !== undefined) {
        await q(`UPDATE participants SET archived = $3 WHERE session_id = $1 AND ${inRoster("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.archived,
        ]);
      }
      if (patch.color !== undefined) {
        await q(`UPDATE participants SET color = $3 WHERE session_id = $1 AND ${inRoster("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.color,
        ]);
      }
      if (patch.readAt !== undefined) {
        await q(`UPDATE participants SET read_at = $3 WHERE session_id = $1 AND ${inRoster("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.readAt,
        ]);
      }
    },

    async pinSession(tenant, scope, sessionId, pinnedBy): Promise<boolean> {
      const rows = await forTenant(tenant).q(
        `INSERT INTO pinned_sessions(tenant_id, scope_id, session_id, pinned_by)
         SELECT $1, $2, s.id, $4
           FROM sessions s
          WHERE s.tenant_id = $1 AND s.id = $3 AND ${PINNABLE_SESSION_SQL}
         ON CONFLICT (tenant_id, scope_id, session_id)
         DO UPDATE SET pinned_by = EXCLUDED.pinned_by, pinned_at = now()
         RETURNING session_id`,
        [tenant.id, canonicalScopeId(scope), sessionId, pinnedBy],
      );
      return rows.length > 0;
    },

    async unpinSession(tenant, scope, sessionId): Promise<boolean> {
      const rows = await forTenant(tenant).q(
        "DELETE FROM pinned_sessions WHERE tenant_id = $1 AND scope_id = $2 AND session_id = $3 RETURNING session_id",
        [tenant.id, canonicalScopeId(scope), sessionId],
      );
      return rows.length > 0;
    },

    async listPinnedSessions(tenant, scopes, principalId, opts): Promise<Map<ScopeId, Session[]>> {
      const unique = [...new Set(scopes.map(canonicalScopeId))];
      const byScope = new Map<ScopeId, Session[]>();
      if (!unique.length) return byScope;
      const limit = opts?.limit === undefined ? undefined : Math.max(0, Math.floor(opts.limit));
      const params: unknown[] = [tenant.id, rosterIds(principalId), personalScope(principalId), unique];
      const limitClause = limit === undefined ? "" : ` LIMIT $${params.push(limit)}`;
      const rows = await forTenant(tenant).q(
        `SELECT ps.scope_id AS pin_scope_id, ${participantViewColumns(LIST_COLUMNS, "$3", "$2", "$1")}
           FROM pinned_sessions ps
           JOIN sessions s ON s.tenant_id = $1 AND s.id = ps.session_id
           JOIN participants p ON p.tenant_id = $1 AND p.session_id = s.id
          WHERE ps.tenant_id = $1
            AND ps.scope_id = ANY($4::text[])
            AND ${inRoster("p.principal_id", "$2")}
            AND ${preferredParticipant("p", "$2")}
            AND ${OWN_CHAT("s")}
            AND ${LISTED_SIDE_CHAT}${BOT_VISIBLE(opts?.botActor)}
          ORDER BY ps.pinned_at DESC, ps.session_id DESC${limitClause}`,
        params,
      );
      for (const row of rows) {
        const scope = row.pin_scope_id as ScopeId;
        const session = rowToParticipantSession(opts?.shared ? { ...row, p_title: null } : row);
        const list = byScope.get(scope);
        if (list) list.push(session);
        else byScope.set(scope, [session]);
      }
      return byScope;
    },

    async listParticipants(): Promise<Participant[]> {
      const rows = await q("SELECT session_id, principal_id FROM participants");
      return rows.map((r) => ({ sessionId: r.session_id as string, principalId: r.principal_id as string }));
    },

    async distinctParticipants(only): Promise<string[]> {
      const rows = only
        ? await forTenant(only.tenant).q(
            `SELECT id AS principal_id FROM unnest($2::text[]) ids(id)
             WHERE (SELECT true FROM participants WHERE tenant_id = $1 AND principal_id = ids.id LIMIT 1)
             UNION
             SELECT principal_id FROM participants WHERE tenant_id = $1 AND cardinality($3::text[]) > 0
               AND strpos(principal_id, '@') > 0 AND principal_id <> lower(principal_id)
               AND lower(principal_id) = ANY($3)
             ORDER BY principal_id`,
            [only.tenant.id, only.ids, only.ids.filter((id) => id.includes("@"))],
          )
        : await q(`${distinctKeys("participants")} SELECT id AS principal_id FROM keys`);
      return rows.map((r) => r.principal_id as string);
    },

    participantsOf: async (sessionId) => (await participantsOfMany([sessionId])).get(sessionId) ?? [],

    participantsOfMany,

    async companionsOf(tenant, principalId, now, limit): Promise<string[]> {
      const rows = await forTenant(tenant).q(
        `SELECT o.principal_id
           FROM participants p
           JOIN sessions s ON s.id = p.session_id AND ${OWN_CHAT("s")}
           JOIN participants o ON o.session_id = p.session_id AND NOT ${inRoster("o.principal_id", "$1")}
          WHERE ${inRoster("p.principal_id", "$1")}
          GROUP BY o.principal_id
          ORDER BY SUM(power(0.5::float8, ($2::float8 - ${USER_ACTIVITY}) / $3::float8)) DESC, o.principal_id
          LIMIT $4`,
        [rosterIds(principalId), now, COMPANION_HALF_LIFE_MS, limit],
      );
      return rows.map((r) => r.principal_id as string);
    },

    async claimReplyNotifications(sessionId, minWorkMs): Promise<ReplyNotificationClaim[]> {
      const rows = await q(
        `WITH reply AS (
           SELECT e.text, e.seq, ${msOf("e.created_at")} AS at FROM items e
            WHERE e.tenant_id = ${TENANT} AND e.session_id = $1 AND ${AGENT_REPLY_ITEM("e")}
            ORDER BY e.seq DESC LIMIT 1
         ), asked AS (
           SELECT ${msOf("MAX(u.created_at)")} AS at FROM items u, reply
            WHERE u.tenant_id = ${TENANT} AND u.session_id = $1 AND u.seq < reply.seq
              AND ${userTurn("u")} AND u.hidden IS DISTINCT FROM true AND u.body->>'speakerId' IS NOT NULL
         )
         UPDATE participants p SET notified_at = reply.at
           FROM sessions s, reply, asked
          WHERE p.session_id = $1 AND s.id = p.session_id AND s.parent_session_id IS NULL AND s.surface = 'web' AND ${LISTED_SIDE_CHAT}
            AND NOT starts_with(s.thread_ref, 'web:' || p.principal_id || ':app-edit:')
            AND NOT (s.fire_and_forget AND p.archived)
            AND reply.at - COALESCE(asked.at, 0) >= $2
            AND reply.at > COALESCE(p.read_at, 0) AND reply.at > COALESCE(p.notified_at, 0)
         RETURNING p.principal_id, COALESCE(p.title, s.title) AS title, COALESCE(reply.text, '') AS text`,
        [sessionId, minWorkMs],
      );
      return rows.map((r) => ({
        principalId: r.principal_id as string,
        title: (r.title as string | null) ?? null,
        text: r.text as string,
      }));
    },
  };
}
