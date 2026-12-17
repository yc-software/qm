import { likeContains } from "../persistence/like.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { personalScope, type ScopeId, type Session } from "../types.ts";
import type { EntrySearchHit, SessionSearchRoom, SessionStore } from "./session-store.ts";
import { tsPrefixQuery } from "./entry-search.ts";
import { msOf, SEARCHABLE_ITEM, searchTypeExpr, TENANT, USER_KINDS } from "./items.ts";
import { participantSessionsSql, preferredParticipant } from "./session-participants.ts";
import { BOT_VISIBLE, OWN_CHAT, rowToParticipantSession, SHARED_ROOM_SESSION_SQL } from "./session-rows.ts";
import { rosterIds } from "../directory/person.ts";

const SEARCH_TIMEOUT_MS = 10_000;
const RARE_TERM_MATCHES = 2_000;
const HIT_COLUMNS = `i.session_id, i.seq, ${searchTypeExpr("i")} AS type,
  CASE WHEN i.kind IN ${USER_KINDS} AND jsonb_typeof(i.body -> 'name') = 'string' THEN i.body ->> 'name' END AS author,
  i.text, ${msOf("i.created_at")} AS created_at`;
const MATCHING_ITEM = `i.tenant_id = ${TENANT} AND i.search @@ to_tsquery('simple', $2) AND ${SEARCHABLE_ITEM("i")}`;
const RECENT_CHATS_FIRST = "ORDER BY c.activity DESC, c.id, i.seq DESC LIMIT $3";
const sessionTitleExpr = (sharedTitle: boolean): string => (sharedTitle ? "s.title" : "COALESCE(p.title, s.title)");
const sessionColumns = (sharedTitle: boolean): string =>
  `s.scope_id, ${sessionTitleExpr(sharedTitle)} AS title, s.channel_name, s.surface, p.archived`;

type Row = Record<string, unknown>;

function roomFilter(room?: SessionSearchRoom) {
  if (!room) return { sql: "", args: [] };
  const base = " AND s.scope_id = $4";
  const shared = room.otherSessions === "surface" ? ` OR (${SHARED_ROOM_SESSION_SQL("s")})` : "";
  return { sql: base + ` AND (s.id = $5${shared})`, args: [room.scopeId, room.sessionId ?? null] };
}

function toHits(rows: Row[]): EntrySearchHit[] {
  return rows.flatMap((r) => {
    const text = (r.text as string | null) ?? "";
    if (!text.trim()) return [];
    return [
      {
        sessionId: r.session_id as string,
        scopeId: r.scope_id as ScopeId,
        ...(r.title != null ? { title: r.title as string } : {}),
        ...(r.channel_name ? { channelName: r.channel_name as string } : {}),
        ...(r.surface ? { surface: r.surface as string } : {}),
        ...(r.archived ? { archived: true } : {}),
        seq: Number(r.seq),
        type: r.type as EntrySearchHit["type"],
        ...(r.author ? { author: r.author as string } : {}),
        text,
        createdAt: Number(r.created_at),
      },
    ];
  });
}

export function createSessionSearch(q: PgPool["q"]): Pick<SessionStore, "searchSessionTitles" | "searchEntries"> {
  const chats = (botActor: boolean | undefined, roomSql: string, sharedTitle: boolean) =>
    `SELECT s.id, ${sessionColumns(sharedTitle)}, COALESCE(s.last_activity, s.created_at) AS activity
       FROM participants p
       JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id AND ${OWN_CHAT("s")}${BOT_VISIBLE(botActor)}
      WHERE p.tenant_id = ${TENANT} AND p.principal_id = ANY($1::text[]) AND ${preferredParticipant("p", "$1")}${roomSql}`;
  const indexHits = (visible: string, cap = "") =>
    `WITH matches AS MATERIALIZED (
       SELECT i.session_id, i.seq FROM items i WHERE ${MATCHING_ITEM} ${cap})
     SELECT n.matches, h.*
       FROM (SELECT count(*) AS matches FROM matches) n
       LEFT JOIN LATERAL (
         SELECT ${HIT_COLUMNS}, c.*
           FROM matches m
           JOIN (${visible}) c ON c.id = m.session_id
           JOIN items i ON i.tenant_id = ${TENANT} AND i.session_id = m.session_id AND i.seq = m.seq
          ${RECENT_CHATS_FIRST}) h ON true`;
  const recentChatHits = (visible: string) =>
    `SELECT ${HIT_COLUMNS}, c.*
       FROM (${visible}) c
      CROSS JOIN LATERAL (
        SELECT i.session_id, i.seq, i.kind, i.variant, i.body, i.text, i.created_at
          FROM items i WHERE ${MATCHING_ITEM} AND i.session_id = c.id ORDER BY i.seq DESC LIMIT $3) i
      ${RECENT_CHATS_FIRST}`;

  return {
    async searchSessionTitles(principalId, query, limit = 20, botActor, room, shared = false): Promise<Session[]> {
      const needle = query.trim();
      if (needle.length < 2) return [];
      const filter = roomFilter(room);
      const sharedTitle = shared || room !== undefined;
      const titleExpr = sessionTitleExpr(sharedTitle);
      const args = [
        rosterIds(principalId),
        likeContains(needle),
        Math.max(1, Math.min(Math.floor(limit), 100)),
        ...filter.args,
        personalScope(principalId),
      ];
      const rows = await q(
        participantSessionsSql(
          ` AND ${OWN_CHAT("s")} AND ${titleExpr} ILIKE $2${BOT_VISIBLE(botActor)}${filter.sql}`,
          undefined,
          `$${args.length}`,
        ) + " ORDER BY COALESCE(s.last_activity, s.created_at) DESC, s.id LIMIT $3",
        args,
        { timeoutMs: SEARCH_TIMEOUT_MS },
      );
      return rows.map((row) => rowToParticipantSession(sharedTitle ? { ...row, p_title: null } : row));
    },

    async searchEntries(principalId, query, limit = 40, botActor, room, shared = false): Promise<EntrySearchHit[]> {
      const ts = tsPrefixQuery(query);
      if (!ts) return [];
      const filter = roomFilter(room);
      const visible = chats(botActor, filter.sql, shared || room !== undefined);
      const capped = Math.max(1, Math.min(limit, 200));
      const args = [rosterIds(principalId), ts, capped, ...filter.args];
      const run = (sql: string, signal?: AbortSignal) => q(sql, args, { timeoutMs: SEARCH_TIMEOUT_MS, signal });
      const rare = await run(indexHits(visible, `LIMIT ${RARE_TERM_MATCHES + 1}`));
      if (Number(rare[0]?.matches) <= RARE_TERM_MATCHES) return toHits(rare);
      const loser = new AbortController();
      const hits = await Promise.any([
        run(recentChatHits(visible), loser.signal),
        run(indexHits(visible), loser.signal),
      ])
        .catch((both: AggregateError) => Promise.reject(both.errors[0]))
        .finally(() => loser.abort());
      return toHits(hits);
    },
  };
}
