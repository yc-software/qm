import { likeContains } from "../persistence/like.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { personalScope, type ScopeId, type Session } from "../types.ts";
import type { EntrySearchHit, SessionSearchRoom, SessionStore } from "./session-store.ts";
import { tsPrefixQuery } from "./entry-search.ts";
import { msOf, SEARCHABLE_ITEM, searchTypeExpr, TENANT, USER_KINDS } from "./items.ts";
import { participantSessionsSql, preferredParticipant } from "./session-participants.ts";
import {
  BOT_VISIBLE,
  NOT_SUBAGENT_THREAD_SQL,
  OWN_CHAT,
  rowToParticipantSession,
  SHARED_ROOM_SESSION_SQL,
} from "./session-rows.ts";
import { rosterIds } from "../directory/person.ts";

const SEARCH_TIMEOUT_MS = 10_000;
const RECENT_SESSIONS = 300;
const HIT_COLUMNS = `i.session_id, i.seq, ${searchTypeExpr("i")} AS type,
  CASE WHEN i.kind IN ${USER_KINDS} AND jsonb_typeof(i.body -> 'name') = 'string' THEN i.body ->> 'name' END AS author,
  i.text, ${msOf("i.created_at")} AS created_at`;
const MATCHING_ITEM = `i.tenant_id = ${TENANT} AND i.search @@ to_tsquery('simple', $2) AND ${SEARCHABLE_ITEM("i")}`;
const NEWEST_FIRST = "ORDER BY i.created_at DESC, i.session_id, i.seq DESC LIMIT $3";
const sessionTitleExpr = (sharedTitle: boolean): string => (sharedTitle ? "s.title" : "COALESCE(p.title, s.title)");
const sessionColumns = (sharedTitle: boolean): string =>
  `s.scope_id, ${sessionTitleExpr(sharedTitle)} AS title, s.channel_name, s.surface, p.archived`;

type Row = Record<string, unknown>;

function roomFilter(room?: SessionSearchRoom) {
  if (!room) return { sql: "", args: [] };
  const base = " AND s.scope_id = $4";
  if (room.otherSessions === "all")
    return {
      sql: base + ` AND (s.id = $5 OR ${NOT_SUBAGENT_THREAD_SQL("s")})`,
      args: [room.scopeId, room.sessionId ?? null],
    };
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
  const entries = (
    roster: string[],
    ts: string,
    limit: number,
    botActor: boolean | undefined,
    room: SessionSearchRoom | undefined,
    sharedTitle: boolean,
    window?: number,
  ) => {
    const filter = roomFilter(room);
    return q(
      `WITH chats AS ${window ? "MATERIALIZED" : ""} (
         SELECT s.id, ${sessionColumns(sharedTitle)}
           FROM participants p
           JOIN sessions s ON s.id = p.session_id AND ${OWN_CHAT("s")}${BOT_VISIBLE(botActor)}
          WHERE p.principal_id = ANY($1::text[]) AND ${preferredParticipant("p", "$1")}${filter.sql}
          ${window ? `ORDER BY COALESCE(s.last_activity, s.created_at) DESC, s.id LIMIT ${window}` : ""})
       SELECT ${HIT_COLUMNS}, c.*, ${window ? "(SELECT count(*) FROM chats)" : "0"} AS chats
         FROM chats c
         JOIN items i ON i.session_id = c.id
        WHERE ${MATCHING_ITEM}
        ${NEWEST_FIRST}`,
      [roster, ts, limit, ...filter.args],
      { timeoutMs: SEARCH_TIMEOUT_MS },
    );
  };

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
      const roster = rosterIds(principalId);
      const capped = Math.max(1, Math.min(limit, 200));
      const sharedTitle = shared || room !== undefined;
      const recent = await entries(roster, ts, capped, botActor, room, sharedTitle, RECENT_SESSIONS);
      const complete = recent.length > 0 && Number(recent[0]!.chats) < RECENT_SESSIONS;
      if (complete || recent.length >= capped) return toHits(recent);
      return toHits(await entries(roster, ts, capped, botActor, room, sharedTitle));
    },
  };
}
