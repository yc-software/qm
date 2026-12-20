import { likeContains } from "../persistence/like.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { personalScope, type ScopeId, type Session } from "../types.ts";
import type { EntrySearchHit, SessionSearchRoom, SessionStore } from "./session-store.ts";
import { queryTerms, tsPhraseQuery, tsPrefixQuery } from "./entry-search.ts";
import { msOf, SEARCHABLE_ITEM, searchTypeExpr, TENANT, USER_KINDS } from "./items.ts";
import { participantSessionsSql, preferredParticipant } from "./session-participants.ts";
import { BOT_VISIBLE, OWN_CHAT, rowToParticipantSession, SHARED_ROOM_SESSION_SQL } from "./session-rows.ts";
import { rosterIds } from "../directory/person.ts";

const SEARCH_TIMEOUT_MS = 10_000;
const RECENCY_HALF_WEIGHT_DAYS = 30;
const INDEX_MATCH_COST = 7;
const sessionTitleExpr = (sharedTitle: boolean): string => (sharedTitle ? "s.title" : "COALESCE(p.title, s.title)");

const RAREST_TERM_MATCHES = `
  SELECT COALESCE(min(c.reltuples * (st.freqs[cardinality(st.words) + 1] + COALESCE((
           SELECT sum(e.freq) FROM unnest(st.words, st.freqs) AS e(word, freq)
            WHERE e.word = t.term OR (t.prefix AND starts_with(e.word, t.term))), 0))), 0)
    FROM (SELECT most_common_elems::text::text[] AS words, most_common_elem_freqs AS freqs
            FROM pg_stats WHERE schemaname = current_schema() AND tablename = 'items' AND attname = 'search') st
   CROSS JOIN pg_class c
   CROSS JOIN unnest($6::text[], $7::boolean[]) AS t(term, prefix)
   WHERE c.oid = 'items'::regclass`;

const score = (col: string): string =>
  `(ts_rank_cd(${col}.search, to_tsquery('simple', $2), 33) + (${col}.search @@ to_tsquery('simple', $3))::int)
   / (1 + EXTRACT(EPOCH FROM now() - ${col}.created_at) / ${RECENCY_HALF_WEIGHT_DAYS * 86_400})`;

const MATCH_COLUMNS = (col: string) => `${col}.session_id, ${col}.seq, ${score(col)} AS score`;

const rankedEntries = (visibleChats: string): string => `
  WITH visible AS MATERIALIZED (${visibleChats}),
  plan AS MATERIALIZED (
    SELECT (${RAREST_TERM_MATCHES}) * ${INDEX_MATCH_COST} < (SELECT sum(v.item_count) FROM visible v) AS by_index),
  matches AS MATERIALIZED (
    SELECT ${MATCH_COLUMNS("m")} FROM (
      SELECT i.session_id, i.seq, i.search, i.created_at FROM items i
       WHERE i.tenant_id = ${TENANT} AND i.search @@ to_tsquery('simple', $2) AND ${SEARCHABLE_ITEM("i")}
      OFFSET 0) m
     WHERE (SELECT by_index FROM plan) AND m.session_id IN (SELECT v.id FROM visible v)
    UNION ALL
    SELECT i.* FROM visible c
     CROSS JOIN LATERAL (
       SELECT ${MATCH_COLUMNS("i")} FROM items i
        WHERE i.tenant_id = ${TENANT} AND i.session_id = c.id AND ${SEARCHABLE_ITEM("i")}
          AND ts_match_vq(i.search, to_tsquery('simple', $2))) i
     WHERE NOT (SELECT by_index FROM plan)),
  placed AS (
    SELECT m.*, row_number() OVER (PARTITION BY m.session_id ORDER BY m.score DESC, m.seq DESC) AS place,
           count(*) OVER (PARTITION BY m.session_id) AS chat_matches
      FROM matches m),
  page AS (
    SELECT p.session_id, p.seq, p.score / p.place AS rank, p.chat_matches FROM placed p
     ORDER BY p.score / p.place DESC, p.session_id, p.seq DESC
     LIMIT $4 OFFSET $5)
  SELECT page.session_id, page.seq, page.rank, page.chat_matches, ${searchTypeExpr("i")} AS type,
         CASE WHEN i.kind IN ${USER_KINDS} AND jsonb_typeof(i.body -> 'name') = 'string' THEN i.body ->> 'name' END AS author,
         i.text, ${msOf("i.created_at")} AS created_at, v.scope_id, v.title, v.channel_name, v.surface, v.archived
    FROM page
    JOIN items i ON i.tenant_id = ${TENANT} AND i.session_id = page.session_id AND i.seq = page.seq
    JOIN visible v ON v.id = page.session_id
   ORDER BY page.rank DESC, page.session_id, page.seq DESC`;

type Row = Record<string, unknown>;

function roomFilter(room?: SessionSearchRoom, first = 4) {
  if (!room) return { sql: "", args: [] };
  const shared = room.otherSessions === "surface" ? ` OR (${SHARED_ROOM_SESSION_SQL("s")})` : "";
  return {
    sql: ` AND s.scope_id = $${first} AND (s.id = $${first + 1}${shared})`,
    args: [room.scopeId, room.sessionId ?? null],
  };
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
        score: Number(r.rank),
        chatMatches: Number(r.chat_matches),
      },
    ];
  });
}

export function createSessionSearch(q: PgPool["q"]): Pick<SessionStore, "searchSessionTitles" | "searchEntries"> {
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

    async searchEntries(principalId, query, limit = 40, botActor, room, shared = false, offset = 0) {
      const ts = tsPrefixQuery(query);
      const phrase = tsPhraseQuery(query);
      if (!ts || !phrase) return [];
      const terms = queryTerms(query);
      const filter = roomFilter(room, 8);
      const title = sessionTitleExpr(shared || room !== undefined);
      const rows = await q(
        rankedEntries(
          `SELECT s.id, s.scope_id, ${title} AS title, s.channel_name, s.surface, p.archived, COALESCE(s.messages, 0) AS item_count
             FROM participants p
             JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id AND ${OWN_CHAT("s")}${BOT_VISIBLE(botActor)}
            WHERE p.tenant_id = ${TENANT} AND p.principal_id = ANY($1::text[]) AND ${preferredParticipant("p", "$1")}${filter.sql}`,
        ),
        [
          rosterIds(principalId),
          ts,
          phrase,
          Math.max(1, Math.floor(limit)),
          Math.max(0, Math.floor(offset)),
          terms.map((t) => t.term),
          terms.map((t) => t.prefix),
          ...filter.args,
        ],
        { timeoutMs: SEARCH_TIMEOUT_MS, jit: false },
      );
      return toHits(rows);
    },
  };
}
