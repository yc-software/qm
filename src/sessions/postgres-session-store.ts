import { rosterIds } from "../directory/person.ts";
import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { randomUUID } from "node:crypto";
import { createPgPool, withPgTransaction, type PoolClient } from "../persistence/pg-pool.ts";
import { personalScope, type Session, type SessionType, type ScopeId } from "../types.ts";
import type {
  NewSessionPin,
  SessionPin,
  DistinctScope,
  SessionDescendant,
  SessionOrigin,
  SessionRef,
  SessionStore,
  StoreOptions,
} from "./session-store.ts";
import { claimRows } from "../tenants/claim.ts";
import { ancestry } from "./session-schema.ts";
import { createSessionSpend } from "./session-spend.ts";
import { createSessionMeetings } from "./session-meetings.ts";
import { createLlmCaptures } from "./llm-captures.ts";
import { createSessionSearch } from "./session-search.ts";
import { createSessionItems, lockSession } from "./session-items.ts";
import { createSessionAdminReads } from "./session-admin-reads.ts";
import { createSessionParticipants, LISTED_SIDE_CHAT, participantSessionsSql } from "./session-participants.ts";
import { LIST_COLUMNS, rowToParticipantSession, rowToSession } from "./session-rows.ts";
import { cronIdOf, sessionOrigin } from "./session-store.ts";
import { authoredUserTurn, TENANT } from "./items.ts";
import { tenantLookup } from "../tenants/lookup.ts";
import { jsonbStringify } from "../util/text.ts";

async function purgeSessionRows(client: PoolClient, sessionId: string, threadRef: string | undefined): Promise<void> {
  await client.query("DELETE FROM session_llm_requests WHERE session_id = $1", [sessionId]);
  await client.query("DELETE FROM participants WHERE session_id = $1", [sessionId]);
  await client.query("DELETE FROM session_pins WHERE session_id = $1", [sessionId]);
  await client.query("DELETE FROM prompt_snapshots WHERE id = $1", [sessionId]);
  if (!threadRef) return;
  const goneRuns = await client.query<{ id: string }>(
    "DELETE FROM runs WHERE session_id = $1 AND status NOT IN ('pending', 'running') RETURNING id",
    [threadRef],
  );
  if (!goneRuns.rows.length) return;
  const runIds = goneRuns.rows.map((r) => r.id);
  await client.query("DELETE FROM run_activity WHERE run_id = ANY($1::text[])", [runIds]);
  await client.query("DELETE FROM run_signals WHERE run_id = ANY($1::text[]) AND consumed_at IS NULL", [runIds]);
}

export function createPostgresSessionStore(connectionString: string, opts: StoreOptions = {}): SessionStore {
  const now = opts.now ?? (() => Date.now());

  async function getMany({
    ids,
    threadRefs,
  }: {
    ids: readonly string[];
    threadRefs: readonly string[];
  }): Promise<Session[]> {
    if (!ids.length && !threadRefs.length) return [];
    return (
      await q("SELECT * FROM sessions WHERE id = ANY($1::text[]) OR thread_ref = ANY($2::text[])", [ids, threadRefs])
    ).map(rowToSession);
  }

  const descendantsOf = async (rootIds: readonly string[]): Promise<SessionDescendant[]> => {
    if (!rootIds.length) return [];
    const rows = await q(
      `WITH RECURSIVE tree(id, root_id, thread_ref) AS (
         SELECT id, parent_session_id, thread_ref FROM sessions WHERE parent_session_id = ANY($1::text[])
         UNION
         SELECT c.id, t.root_id, c.thread_ref FROM tree t
           CROSS JOIN LATERAL (SELECT id, thread_ref FROM sessions WHERE parent_session_id = t.id OFFSET 0) c
       )
       SELECT id, root_id, thread_ref FROM tree`,
      [[...rootIds]],
    );
    return rows.map((r) => ({ id: r.id as string, rootId: r.root_id as string, threadRef: r.thread_ref as string }));
  };

  const db = createPgPool(connectionString);
  const { pool, q } = db;
  const participants = createSessionParticipants(q, db.forTenant);

  return {
    tenantLookup: tenantLookup(db),
    async getOrCreateByThread(threadRef, type, scopeId, channelName, surface, facts): Promise<Session> {
      const heal = async (row: Record<string, unknown>): Promise<Session> => {
        const s = rowToSession(row);
        if (channelName && s.channelName !== channelName) {
          await q("UPDATE sessions SET channel_name = $2 WHERE id = $1", [s.id, channelName]);
          s.channelName = channelName;
        }
        const healSurface = !!surface && !s.surface;
        const healFire = facts?.fireAndForget === true && !s.fireAndForget;
        if (healSurface || healFire) {
          const [healed] = await q(
            "UPDATE sessions SET surface = COALESCE(surface, $2), fire_and_forget = fire_and_forget OR ($3 AND type = 'dm') WHERE id = $1 RETURNING fire_and_forget",
            [s.id, surface ?? null, healFire],
          );
          if (healSurface) s.surface = surface;
          if (healed?.fire_and_forget === true) s.fireAndForget = true;
        }
        if (facts?.surfaceBinding && !s.surfaceBinding) {
          await q("UPDATE sessions SET slack_binding = $2::jsonb WHERE id = $1 AND slack_binding IS NULL", [
            s.id,
            JSON.stringify(facts.surfaceBinding),
          ]);
          s.surfaceBinding = facts.surfaceBinding;
        }
        if (facts?.context && canonicalJson(s.spawnMeta) !== canonicalJson(facts.context)) {
          const [healed] = await q("UPDATE sessions SET spawn_meta = $2 WHERE id = $1 RETURNING bot_work", [
            s.id,
            JSON.stringify(facts.context),
          ]);
          s.spawnMeta = facts.context;
          if (healed?.bot_work === true) s.botWork = true;
          else delete s.botWork;
        }
        return s;
      };
      const existing = await q("SELECT * FROM sessions WHERE thread_ref = $1", [threadRef]);
      if (existing[0]) return heal(existing[0]);
      const session: Session = {
        id: randomUUID(),
        type,
        scopeId,
        threadRef,
        createdAt: now(),
        ...(channelName ? { channelName } : {}),
        ...(surface ? { surface } : {}),
      };
      const rows = await q(
        "INSERT INTO sessions(id, type, scope_id, thread_ref, created_at, channel_name, surface, last_activity, messages, turns, origin, origin_id, ephemeral, fire_and_forget) VALUES ($1,$2,$3,$4,$5,$6,$7,$5,0,0,$8,$9,$10,$11) ON CONFLICT (tenant_id, thread_ref) DO UPDATE SET surface = COALESCE(sessions.surface, EXCLUDED.surface) RETURNING *",
        [
          session.id,
          session.type,
          session.scopeId,
          session.threadRef,
          session.createdAt,
          channelName ?? null,
          surface ?? null,
          sessionOrigin(threadRef),
          cronIdOf(threadRef),
          facts?.ephemeral === true,
          facts?.fireAndForget === true,
        ],
      );
      return heal(rows[0]!);
    },

    async ensureWebHomes(homes): Promise<Map<string, string>> {
      if (!homes.length) return new Map();
      const unique = new Map<string, { threadRef: string; scopeId: ScopeId; principalId: string }>();
      for (const home of homes) if (!unique.has(home.threadRef)) unique.set(home.threadRef, home);
      const rows = [...unique.values()]
        .sort((a, b) => {
          if (a.threadRef < b.threadRef) return -1;
          return a.threadRef > b.threadRef ? 1 : 0;
        })
        .map(({ threadRef, scopeId, principalId }) => ({
          id: randomUUID(),
          thread_ref: threadRef,
          scope_id: scopeId,
          principal_id: principalId,
          origin: sessionOrigin(threadRef),
          origin_id: cronIdOf(threadRef) ?? null,
        }));
      await q(
        `WITH input AS (
           SELECT id, thread_ref, scope_id, principal_id, origin, origin_id
           FROM jsonb_to_recordset($1::jsonb) AS x(id text, thread_ref text, scope_id text, principal_id text, origin text, origin_id text)
         ),
         existing AS (
           SELECT id, thread_ref, surface
           FROM sessions
           WHERE thread_ref IN (SELECT thread_ref FROM input)
         ),
         healed AS (
           UPDATE sessions
           SET surface = 'web'
           WHERE id IN (SELECT id FROM existing WHERE surface IS NULL)
         ),
         inserted AS (
           INSERT INTO sessions(id, type, scope_id, thread_ref, created_at, surface, last_activity, messages, turns, origin, origin_id, ephemeral, fire_and_forget)
           SELECT i.id, 'dm', i.scope_id, i.thread_ref, $2, 'web', $2, 0, 0, i.origin, i.origin_id, false, false
           FROM input i
           WHERE NOT EXISTS (SELECT 1 FROM existing e WHERE e.thread_ref = i.thread_ref)
           ON CONFLICT (tenant_id, thread_ref) DO UPDATE
             SET surface = COALESCE(sessions.surface, EXCLUDED.surface)
           RETURNING id, thread_ref
         ),
         resolved AS (
           SELECT id, thread_ref FROM existing
           UNION ALL
           SELECT id, thread_ref FROM inserted
         ),
         linked AS (
           INSERT INTO participants(session_id, principal_id, title)
           SELECT r.id, i.principal_id, NULL
           FROM resolved r
           JOIN input i ON i.thread_ref = r.thread_ref
           ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING
         )
         SELECT thread_ref FROM resolved`,
        [jsonbStringify(rows), now()],
      );
      return new Map(homes.map(({ principalId, threadRef }) => [principalId, threadRef]));
    },

    getMany,
    async getByThread(threadRef): Promise<Session | null> {
      return (await getMany({ ids: [], threadRefs: [threadRef] }))[0] ?? null;
    },

    async get(id): Promise<Session | null> {
      return (await getMany({ ids: [id], threadRefs: [] }))[0] ?? null;
    },

    async updateTitle(sessionId, title): Promise<void> {
      await q("UPDATE sessions SET title = $2 WHERE id = $1", [sessionId, title]);
    },

    async sideChatsOf(sessionId, principalId) {
      const forks = `s.forked_from_session_id = $${principalId === undefined ? 1 : 2} AND s.side_chat IS NOT NULL`;
      const asked = `EXISTS (SELECT 1 FROM items i WHERE i.tenant_id = ${TENANT} AND i.session_id = s.id
           AND i.seq > s.fork_boundary_seq AND i.kind = 'UserMessage')`;
      const queued = `EXISTS (SELECT 1 FROM runs r WHERE r.tenant_id = ${TENANT} AND r.session_id = s.thread_ref
           AND r.status IN ('pending', 'running'))`;
      const rows = await q(
        principalId === undefined
          ? `SELECT s.* FROM sessions s WHERE ${forks} AND ${asked} ORDER BY s.created_at`
          : participantSessionsSql(` AND ${forks} AND (${asked} OR ${queued}) ORDER BY s.created_at`, undefined, "$3"),
        principalId === undefined ? [sessionId] : [rosterIds(principalId), sessionId, personalScope(principalId)],
      );
      return rows.map(principalId === undefined ? rowToSession : rowToParticipantSession);
    },

    async forkOrigin(tenant, sessionId): Promise<Session | null> {
      const rows = await db.forTenant(tenant).q(
        `WITH RECURSIVE chain(id, source_id) AS (
           SELECT id, forked_from_session_id FROM sessions WHERE tenant_id = $1 AND id = $2
           UNION
           SELECT s.id, s.forked_from_session_id FROM chain c JOIN sessions s ON s.tenant_id = $1 AND s.id = c.source_id
         )
         SELECT s.* FROM chain c JOIN sessions s ON s.tenant_id = $1 AND s.id = c.id
          WHERE NOT EXISTS (SELECT 1 FROM chain source WHERE source.id = c.source_id)`,
        [tenant.id, sessionId],
      );
      return rows[0] ? rowToSession(rows[0]) : null;
    },

    async updateSideChat(sessionId, patch) {
      await q("UPDATE sessions SET side_chat = side_chat || $2::jsonb WHERE id = $1 AND side_chat IS NOT NULL", [
        sessionId,
        JSON.stringify(patch),
      ]);
    },

    async updateForkProvenance(sessionId, provenance): Promise<void> {
      await q(
        "UPDATE sessions SET forked_from_session_id = $2, forked_from_title = $3, fork_boundary_seq = $4, side_chat = $5 WHERE id = $1",
        [
          sessionId,
          provenance.forkedFrom.sessionId,
          provenance.forkedFrom.title ?? null,
          provenance.forkBoundarySeq,
          provenance.sideChat ? JSON.stringify(provenance.sideChat) : null,
        ],
      );
    },

    async setParentSession(sessionId, parentSessionId): Promise<void> {
      await q("UPDATE sessions SET parent_session_id = $2 WHERE id = $1", [sessionId, parentSessionId]);
    },

    async setSpawnMeta(sessionId, meta): Promise<void> {
      await q("UPDATE sessions SET spawn_meta = $2 WHERE id = $1", [sessionId, JSON.stringify(meta)]);
    },

    async setRuntime(sessionId, runtime): Promise<void> {
      await q("UPDATE sessions SET runtime = $2::jsonb WHERE id = $1 AND runtime IS DISTINCT FROM $2::jsonb", [
        sessionId,
        JSON.stringify(runtime),
      ]);
    },

    async setPersona(sessionId, personaId): Promise<void> {
      await q("UPDATE sessions SET persona_id = $2 WHERE id = $1", [sessionId, personaId]);
    },

    async personasOfThreads(threadRefs): Promise<Map<string, Set<string>>> {
      const found = new Map<string, Set<string>>();
      if (!threadRefs.length) return found;
      const rows = await q(
        "SELECT DISTINCT thread_ref, persona_id FROM sessions WHERE thread_ref = ANY($1::text[]) AND persona_id IS NOT NULL",
        [threadRefs],
      );
      for (const r of rows) {
        const ref = r.thread_ref as string;
        found.set(ref, (found.get(ref) ?? new Set()).add(r.persona_id as string));
      }
      return found;
    },

    async endedInFailure(sessionIds): Promise<Set<string>> {
      if (!sessionIds.length) return new Set();
      const rows = await q(
        `SELECT ids.id FROM unnest($1::text[]) AS ids(id)
         CROSS JOIN LATERAL (
           SELECT kind FROM items WHERE tenant_id = ${TENANT} AND session_id = ids.id ORDER BY seq DESC LIMIT 1
         ) last
         WHERE last.kind = 'Error'`,
        [[...new Set(sessionIds)]],
      );
      return new Set(rows.map((row) => row.id as string));
    },

    async childrenOf(parentSessionId): Promise<Session[]> {
      const rows = await q("SELECT * FROM sessions WHERE parent_session_id = $1 ORDER BY created_at", [
        parentSessionId,
      ]);
      return rows.map(rowToSession);
    },

    async dependentsOf(tenant, sessionId) {
      const rows = await db.forTenant(tenant).q(
        `WITH RECURSIVE tree(id, thread_ref) AS (
           VALUES ($2::text, NULL::text)
           UNION
           SELECT c.id, c.thread_ref FROM tree t CROSS JOIN LATERAL (
             SELECT id, thread_ref FROM sessions WHERE tenant_id = $1 AND parent_session_id = t.id
             UNION ALL
             SELECT s.id, s.thread_ref FROM sessions s
              WHERE s.tenant_id = $1 AND s.forked_from_session_id = t.id AND NOT ${LISTED_SIDE_CHAT}
           ) c
         )
         SELECT id, thread_ref FROM tree WHERE thread_ref IS NOT NULL`,
        [tenant.id, sessionId],
      );
      return rows.map((r) => ({ id: r.id as string, threadRef: r.thread_ref as string }));
    },

    async shareChat(tenant, rosterFrom, sessionIds, memberIds, scopeId, spawnMeta) {
      await db.forTenant(tenant).q(
        `WITH moved AS (
           UPDATE sessions s
              SET type = 'group', fire_and_forget = false, scope_id = $4, spawn_meta = COALESCE(m.meta, s.spawn_meta)
             FROM unnest($3::text[], $5::text[]) AS m(id, meta)
            WHERE s.tenant_id = $1 AND s.id = m.id
           RETURNING s.id
         ), roster AS (
           SELECT principal_id FROM participants WHERE tenant_id = $1 AND session_id = $2
           UNION SELECT unnest($6::text[])
         )
         INSERT INTO participants(tenant_id, session_id, principal_id)
         SELECT $1, moved.id, roster.principal_id FROM moved CROSS JOIN roster
         ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING`,
        [
          tenant.id,
          rosterFrom,
          [...sessionIds],
          scopeId,
          sessionIds.map((id) => {
            const meta = spawnMeta.get(id);
            return meta ? JSON.stringify(meta) : null;
          }),
          [...memberIds],
        ],
      );
    },

    unshareChat: (tenant, sessionIds, memberId) => participants.removeParticipants(sessionIds, [memberId], tenant),

    async deleteSession(sessionId): Promise<boolean> {
      return withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        const gone = await client.query<{ thread_ref: string }>(
          `DELETE FROM sessions
            WHERE id = $1
              AND NOT EXISTS (
                SELECT 1 FROM runs
                 WHERE tenant_id = ${TENANT} AND session_id = sessions.thread_ref AND status IN ('pending', 'running')
              )
           RETURNING thread_ref`,
          [sessionId],
        );
        if (gone.rowCount === 0) return false;
        await purgeSessionRows(client, sessionId, gone.rows[0]?.thread_ref);
        return true;
      });
    },

    async claimExpiredEphemeral(cutoff, limit = 100, afterId = "") {
      return claimRows(db, "claim_expired_ephemeral_sessions", [cutoff, limit, afterId]);
    },

    async markEphemeralExpired(tenant, sessionId) {
      await db
        .forTenant(tenant)
        .q("UPDATE sessions SET created_at = 0, last_activity = 0 WHERE id = $1 AND ephemeral = true", [sessionId]);
    },

    async deleteSessionIfEmpty(sessionId): Promise<boolean> {
      return withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        const gone = await client.query<{ thread_ref: string }>(
          `DELETE FROM sessions
            WHERE id = $1
              AND NOT EXISTS (SELECT 1 FROM items WHERE tenant_id = ${TENANT} AND session_id = $1)
              AND NOT EXISTS (
                SELECT 1 FROM runs
                 WHERE tenant_id = ${TENANT} AND session_id = sessions.thread_ref AND status IN ('pending', 'running')
              )
           RETURNING thread_ref`,
          [sessionId],
        );
        if (gone.rowCount === 0) return false;
        await purgeSessionRows(client, sessionId, gone.rows[0]?.thread_ref);
        return true;
      });
    },

    async descendantsOf(rootIds): Promise<SessionDescendant[]> {
      return descendantsOf(rootIds);
    },

    async inheritedOrigin(session): Promise<SessionOrigin> {
      const rows = await q(
        `WITH RECURSIVE ${ancestry("s.id = $1")} SELECT origin FROM ancestry ORDER BY cardinality(path) DESC LIMIT 1`,
        [session.id],
      );
      return (rows[0]?.origin as SessionOrigin | undefined) ?? "conversation";
    },

    async listDescendantsForParticipant(rootId, principalId, limit): Promise<Session[]> {
      const ids = (await descendantsOf([rootId])).map((d) => d.id).slice(0, Math.max(0, Math.floor(limit)));
      if (!ids.length) return [];
      const rows = await q(
        participantSessionsSql(" AND s.id = ANY($2::text[])", LIST_COLUMNS, "$3") + " ORDER BY s.created_at, s.id",
        [rosterIds(principalId), ids, personalScope(principalId)],
      );
      return rows.map(rowToParticipantSession);
    },

    async sameScopeAncestors(threadRefs) {
      const rows = await q(
        `WITH RECURSIVE up(leaf_scope, id, scope_id, parent_id, depth, path) AS (
           SELECT l.scope_id, p.id, p.scope_id, p.parent_session_id, 1, ARRAY[l.id, p.id]
             FROM sessions l JOIN sessions p ON p.id = l.parent_session_id AND p.id <> l.id WHERE l.thread_ref = ANY($1::text[])
           UNION ALL
           SELECT u.leaf_scope, p.id, p.scope_id, p.parent_session_id, u.depth + 1, u.path || p.id FROM up u
             CROSS JOIN LATERAL (SELECT * FROM sessions WHERE id = u.parent_id OFFSET 0) p WHERE NOT p.id = ANY(u.path)
         ), hits AS (SELECT id, min(depth) AS depth FROM up WHERE scope_id = leaf_scope GROUP BY id)
         SELECT s.* FROM hits JOIN sessions s ON s.id = hits.id ORDER BY hits.depth, s.id`,
        [[...threadRefs]],
      );
      return rows.map(rowToSession);
    },

    async addPin(sessionId, pin: NewSessionPin, maxPins?: number): Promise<SessionPin | null> {
      const rec: SessionPin = { ...pin, id: randomUUID(), sessionId, createdAt: now() };
      return withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        const inserted = await client.query(
          `INSERT INTO session_pins(id, session_id, text, entry_seq, added_by, created_at)
           SELECT $1, $2, $3, $4, $5, $6
            WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $2)
              AND ($7::int IS NULL OR (SELECT COUNT(*) FROM session_pins WHERE session_id = $2) < $7)
           RETURNING id`,
          [rec.id, sessionId, rec.text ?? null, rec.entrySeq ?? null, rec.addedBy, rec.createdAt, maxPins ?? null],
        );
        return inserted.rowCount ? rec : null;
      });
    },

    async listPins(sessionId): Promise<SessionPin[]> {
      const rows = await q(
        "SELECT id, session_id, text, entry_seq, added_by, created_at FROM session_pins WHERE session_id = $1 ORDER BY created_at ASC, id ASC",
        [sessionId],
      );
      return rows.map((r) => ({
        id: r.id as string,
        sessionId: r.session_id as string,
        ...(r.text != null ? { text: r.text as string } : {}),
        ...(r.entry_seq != null ? { entrySeq: Number(r.entry_seq) } : {}),
        addedBy: r.added_by as string,
        createdAt: Number(r.created_at),
      }));
    },

    async removePin(sessionId, pinId): Promise<boolean> {
      const res = await q("DELETE FROM session_pins WHERE session_id = $1 AND id = $2 RETURNING id", [
        sessionId,
        pinId,
      ]);
      return res.length > 0;
    },

    async listByScope(scope): Promise<Session[]> {
      const rows = await q(
        "SELECT * FROM sessions WHERE scope_id = $1 AND NOT ephemeral ORDER BY created_at DESC, id DESC",
        [scope],
      );
      return rows.map(rowToSession);
    },

    async scopeHasSessions(scope): Promise<boolean> {
      const rows = await q("SELECT EXISTS(SELECT 1 FROM sessions WHERE scope_id = $1 AND NOT ephemeral) AS present", [
        scope,
      ]);
      return Boolean(rows[0]?.present);
    },

    async personHasAuthoredTurns(tenant, principalIds): Promise<boolean> {
      const rows = await db.forTenant(tenant).q(
        `SELECT EXISTS(SELECT 1 FROM items
                        WHERE tenant_id = $1 AND author = ANY($2) AND ${authoredUserTurn("items")}) AS present`,
        [tenant.id, principalIds],
      );
      return Boolean(rows[0]?.present);
    },

    async personHasSentWebMessage(tenant, principalIds): Promise<boolean> {
      const rows = await db.forTenant(tenant).q(
        `SELECT EXISTS(SELECT 1 FROM items i JOIN sessions s ON s.id = i.session_id AND s.surface = 'web'
                        WHERE i.tenant_id = $1 AND i.author = ANY($2) AND ${authoredUserTurn("i")}
                          AND i.hidden IS DISTINCT FROM true AND i.body->>'speakerId' = i.author) AS present`,
        [tenant.id, principalIds],
      );
      return Boolean(rows[0]?.present);
    },

    async sessionsByThreadRefs(threadRefs): Promise<SessionRef[]> {
      if (threadRefs.length === 0) return [];
      const rows = await q("SELECT id, thread_ref, scope_id, type, title FROM sessions WHERE thread_ref = ANY($1)", [
        [...new Set(threadRefs)],
      ]);
      return rows.map((r) => ({
        id: r.id as string,
        threadRef: r.thread_ref as string,
        scopeId: r.scope_id as ScopeId,
        type: r.type as SessionType,
        title: (r.title as string | null) ?? null,
      }));
    },

    async distinctScopes(): Promise<DistinctScope[]> {
      const rows = await q("SELECT scope_id, MAX(channel_name) AS channel_name FROM sessions GROUP BY scope_id");
      return rows.map((r) => ({
        scopeId: r.scope_id as ScopeId,
        ...(r.channel_name != null ? { channelName: r.channel_name as string } : {}),
      }));
    },

    ...createSessionSearch(q),
    ...createLlmCaptures({ db, now }),
    ...createSessionItems({ db, now }),
    ...participants,
    ...createSessionAdminReads(q),
    ...createSessionSpend({ db, now }),
    ...createSessionMeetings(db),
  };
}
