import { likeContains } from "../persistence/like.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { ScopeId, Session } from "../types.ts";
import type { EntrySearchHit, SessionStore } from "./session-store.ts";
import { tsPrefixQuery } from "./entry-search.ts";
import { msOf, SEARCHABLE_ITEM, searchTypeExpr, TENANT, USER_KINDS } from "./items.ts";
import { participantSessionsSql } from "./session-participants.ts";
import { BOT_VISIBLE, OWN_CHAT, rowToParticipantSession } from "./session-rows.ts";
import { rosterIds } from "../directory/person.ts";
import { reportFailure } from "../util/errors.ts";

const SEARCH_TIMEOUT_MS = 10_000;
const RECENT_SESSIONS = 300;
const ALL_SESSIONS_TIMEOUT_MS = 2_000;
const HIT_COLUMNS = `i.session_id, i.seq, ${searchTypeExpr("i")} AS type,
  CASE WHEN i.kind IN ${USER_KINDS} AND jsonb_typeof(i.body -> 'name') = 'string' THEN i.body ->> 'name' END AS author,
  i.text, ${msOf("i.created_at")} AS created_at`;
const MATCHING_ITEM = `i.tenant_id = ${TENANT} AND i.search @@ to_tsquery('simple', $2) AND ${SEARCHABLE_ITEM("i")}`;
const NEWEST_FIRST = "ORDER BY i.created_at DESC, i.session_id, i.seq DESC LIMIT $3";
const SESSION_COLUMNS = "s.scope_id, COALESCE(p.title, s.title) AS title, s.channel_name, s.surface, p.archived";

type Row = Record<string, unknown>;

function isTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "57014";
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
  const recentEntries = async (roster: string[], ts: string, limit: number, botActor?: boolean) => {
    const sessions = await q(
      `SELECT s.id, ${SESSION_COLUMNS}
         FROM participants p
         JOIN sessions s ON s.id = p.session_id AND ${OWN_CHAT("s")}${BOT_VISIBLE(botActor)}
        WHERE p.principal_id = ANY($1::text[])
        ORDER BY COALESCE(s.last_activity, s.created_at) DESC, s.id
        LIMIT $2`,
      [roster, RECENT_SESSIONS],
      { timeoutMs: SEARCH_TIMEOUT_MS },
    );
    if (!sessions.length) return { rows: [], complete: true };
    const byId = new Map(sessions.map((s) => [s.id as string, s]));
    const items = await q(
      `SELECT ${HIT_COLUMNS} FROM items i WHERE i.session_id = ANY($1::text[]) AND ${MATCHING_ITEM} ${NEWEST_FIRST}`,
      [[...byId.keys()], ts, limit],
      { timeoutMs: SEARCH_TIMEOUT_MS },
    );
    return {
      rows: items.map((i) => ({ ...byId.get(i.session_id as string), ...i })),
      complete: sessions.length < RECENT_SESSIONS,
    };
  };

  const allEntries = (roster: string[], ts: string, limit: number, botActor?: boolean) =>
    q(
      `SELECT ${HIT_COLUMNS}, ${SESSION_COLUMNS}
         FROM items i
         JOIN participants p ON p.session_id = i.session_id AND p.principal_id = ANY($1::text[])
         JOIN sessions s ON s.id = i.session_id AND ${OWN_CHAT("s")}${BOT_VISIBLE(botActor)}
        WHERE ${MATCHING_ITEM}
        ${NEWEST_FIRST}`,
      [roster, ts, limit],
      { timeoutMs: ALL_SESSIONS_TIMEOUT_MS },
    );

  return {
    async searchSessionTitles(principalId, query, limit = 20, botActor): Promise<Session[]> {
      const needle = query.trim();
      if (needle.length < 2) return [];
      const rows = await q(
        participantSessionsSql(
          ` AND ${OWN_CHAT("s")} AND COALESCE(p.title, s.title) ILIKE $2${BOT_VISIBLE(botActor)}`,
        ) + " ORDER BY COALESCE(s.last_activity, s.created_at) DESC, s.id LIMIT $3",
        [rosterIds(principalId), likeContains(needle), Math.max(1, Math.min(Math.floor(limit), 100))],
        { timeoutMs: SEARCH_TIMEOUT_MS },
      );
      return rows.map(rowToParticipantSession);
    },

    async searchEntries(principalId, query, limit = 40, botActor): Promise<EntrySearchHit[]> {
      const ts = tsPrefixQuery(query);
      if (!ts) return [];
      const roster = rosterIds(principalId);
      const capped = Math.max(1, Math.min(limit, 200));
      const recent = await recentEntries(roster, ts, capped, botActor);
      if (recent.complete || recent.rows.length >= capped) return toHits(recent.rows);
      const all = await allEntries(roster, ts, capped, botActor).catch((error: unknown) => {
        if (!isTimeout(error)) throw error;
        reportFailure("session search: all-chats message search timed out", error);
        return recent.rows;
      });
      return toHits(all);
    },
  };
}
