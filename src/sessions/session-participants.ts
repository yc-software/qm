import { hasAllPeople, rosterIds } from "../directory/person.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { likeContains } from "../persistence/like.ts";
import { jsonbStringify } from "../util/text.ts";
import type { ScopeId, Session } from "../types.ts";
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
  OWN_CHAT,
  PARTICIPANT_SESSION_COLUMNS,
  rowToParticipantSession,
  USER_ACTIVITY,
} from "./session-rows.ts";

const samePerson = (column: string, param: string): string => `${column} = ANY(${param}::text[])`;
const COMPANION_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const SEES_ITEMS = "COALESCE(s.messages, 0) > 0";
export const LISTED_SIDE_CHAT = "(s.side_chat IS NULL OR s.side_chat->>'expanded' = 'true')";
const HAS_CONTENT = `(NULLIF(btrim(COALESCE(p.title, s.title)), '') IS NOT NULL OR ${SEES_ITEMS})`;
export const preferredParticipant = (alias: string, param: string): string =>
  `NOT EXISTS (
     SELECT 1 FROM participants p2
      WHERE p2.session_id = ${alias}.session_id
        AND ${samePerson("p2.principal_id", param)}
        AND array_position(${param}::text[], p2.principal_id) < array_position(${param}::text[], ${alias}.principal_id)
   )`;
export const participantSessionsSql = (
  extraWhere: string,
  columns = PARTICIPANT_SESSION_COLUMNS,
  people = "$1",
): string =>
  `SELECT ${columns}, p.title AS p_title, p.archived AS p_archived, p.pinned AS p_pinned, p.color AS p_color,
          p.read_at AS p_read_at,
          (SELECT count(*) FROM items m
            WHERE m.tenant_id = ${TENANT} AND m.session_id = s.id AND m.body ? 'mentions' AND m.kind IN ${USER_KINDS}
              AND m.created_at > to_timestamp(COALESCE(p.read_at, 0) / 1000.0)
              AND m.body->'mentions' ?| ${people}::text[]) AS p_mentions,
          (SELECT ${msOf("MAX(e.created_at)")} FROM items e
            WHERE e.tenant_id = ${TENANT} AND e.session_id = s.id AND ${AGENT_REPLY_ITEM("e")}) AS agent_last_reply,
          ${USER_ACTIVITY} AS user_last_activity,
          ${SEES_ITEMS} AS has_entries
     FROM sessions s
     JOIN participants p ON p.session_id = s.id
    WHERE ${samePerson("p.principal_id", people)}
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
  | "getForParticipant"
  | "getForParticipants"
  | "updateParticipantView"
  | "listParticipants"
  | "distinctParticipants"
  | "participantsOf"
  | "participantsOfMany"
  | "companionsOf"
  | "claimReplyNotifications"
> {
  const participantSessions: SessionStore["listByParticipant"] = async (principalId, opts) => {
    const limit = opts?.limit === undefined ? undefined : Math.max(0, Math.floor(opts.limit));
    const params: unknown[] = [rosterIds(principalId)];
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
            FROM sessions s WHERE s.id = p.session_id AND NOT s.ephemeral AND ${NOT_AUTOMATION_SURFACE("s")} OFFSET 0
        ) s
        WHERE ${samePerson("p.principal_id", "$1")}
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
    const params: unknown[] = [rosterIds(principalId)];
    const where: string[] = [
      samePerson("p.principal_id", "$1"),
      preferredParticipant("p", "$1"),
      OWN_CHAT("s"),
      LISTED_SIDE_CHAT,
      HAS_CONTENT,
    ];
    const param = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    where.push(query.archived === true ? "p.archived" : "NOT p.archived");
    if (query.pinned !== undefined) where.push(query.pinned ? "p.pinned" : "NOT p.pinned");
    if (query.surface !== undefined) where.push(`s.surface = ${param(query.surface)}`);
    if (query.scopeId !== undefined) where.push(`s.scope_id = ${param(query.scopeId)}`);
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
      query.pinned === true ||
      query.sessionIds !== undefined ||
      Boolean(query.titleQuery?.trim());
    const page = await q(
      `SELECT s.id, ${USER_ACTIVITY} AS activity
         FROM participants p ${
           query.scopeId === undefined && narrowedByParticipant
             ? "CROSS JOIN LATERAL (SELECT * FROM sessions WHERE id = p.session_id OFFSET 0) s"
             : "JOIN sessions s ON s.id = p.session_id"
         }
        WHERE ${where.join(" AND ")}
        ORDER BY ${USER_ACTIVITY} DESC, s.id DESC
        LIMIT ${param(limit + 1)}`,
      params,
    );
    const more = page.length > limit;
    const ids = page.slice(0, limit).map((row) => row.id as string);
    if (!ids.length) return { sessions: [], next: null };
    const rows = await q(participantSessionsSql(" AND s.id = ANY($2::text[])", LIST_COLUMNS), [
      rosterIds(principalId),
      ids,
    ]);
    const byId = new Map(rows.map((row) => [row.id as string, rowToParticipantSession(row)]));
    const last = page[limit - 1];
    return {
      sessions: ids.flatMap((id) => byId.get(id) ?? []),
      next: more && last ? { activity: Number(last.activity), id: last.id as string } : null,
    };
  };
  const participantSessionRows = async (
    pairs: readonly { principalId: string; sessionId: string }[],
  ): Promise<Array<Record<string, unknown> | undefined>> => {
    if (!pairs.length) return [];
    const rows = await q(
      `SELECT h.i AS pair_index, x.*
         FROM jsonb_to_recordset($1::jsonb) AS h(i int, session_id text, ids text[])
        CROSS JOIN LATERAL (${participantSessionsSql(" AND s.id = h.session_id", undefined, "h.ids")} LIMIT 1) x`,
      [
        jsonbStringify(
          pairs.map(({ principalId, sessionId }, i) => ({ i, session_id: sessionId, ids: rosterIds(principalId) })),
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

  const deleteParticipants = async (sessionIds: readonly string[], principalIds: readonly string[]): Promise<void> => {
    const uniqueSessions = [...new Set(sessionIds)];
    const ids = [...new Set(principalIds.flatMap(rosterIds))];
    if (!uniqueSessions.length || !ids.length) return;
    await q(`DELETE FROM participants WHERE session_id = ANY($1::text[]) AND ${samePerson("principal_id", "$2")}`, [
      uniqueSessions,
      ids,
    ]);
  };

  return {
    listByParticipant: participantSessions,
    participantScopes,
    listParticipantPage: participantPage,
    getForParticipant: participantSession,

    getForParticipants: async (pairs) =>
      (await participantSessionRows(pairs)).map((row) => (row ? rowToParticipantSession(row) : null)),
    addParticipant: (sessionId, principalId, title) => insertParticipants([sessionId], [principalId], title),
    addParticipants: insertParticipants,
    removeParticipant: (sessionId, principalId) => deleteParticipants([sessionId], [principalId]),
    removeParticipants: deleteParticipants,

    async updateParticipantView(sessionId, principalId, patch): Promise<void> {
      if (patch.title !== undefined) {
        await q(`UPDATE participants SET title = $3 WHERE session_id = $1 AND ${samePerson("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.title,
        ]);
      }
      if (patch.archived !== undefined) {
        await q(`UPDATE participants SET archived = $3 WHERE session_id = $1 AND ${samePerson("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.archived,
        ]);
      }
      if (patch.pinned !== undefined) {
        await q(`UPDATE participants SET pinned = $3 WHERE session_id = $1 AND ${samePerson("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.pinned,
        ]);
      }
      if (patch.color !== undefined) {
        await q(`UPDATE participants SET color = $3 WHERE session_id = $1 AND ${samePerson("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.color,
        ]);
      }
      if (patch.readAt !== undefined) {
        await q(`UPDATE participants SET read_at = $3 WHERE session_id = $1 AND ${samePerson("principal_id", "$2")}`, [
          sessionId,
          rosterIds(principalId),
          patch.readAt,
        ]);
      }
    },

    async listParticipants(): Promise<Participant[]> {
      const rows = await q("SELECT session_id, principal_id FROM participants");
      return rows.map((r) => ({ sessionId: r.session_id as string, principalId: r.principal_id as string }));
    },

    async distinctParticipants(): Promise<string[]> {
      const rows = await q("SELECT DISTINCT principal_id FROM participants");
      return rows.map((r) => r.principal_id as string);
    },

    participantsOf: async (sessionId) => (await participantsOfMany([sessionId])).get(sessionId) ?? [],

    participantsOfMany,

    async companionsOf(tenant, principalId, now, limit): Promise<string[]> {
      const rows = await forTenant(tenant).q(
        `SELECT o.principal_id
           FROM participants p
           JOIN sessions s ON s.id = p.session_id AND ${OWN_CHAT("s")}
           JOIN participants o ON o.session_id = p.session_id AND NOT ${samePerson("o.principal_id", "$1")}
          WHERE ${samePerson("p.principal_id", "$1")}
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
