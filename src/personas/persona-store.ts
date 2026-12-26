import { claimRows, type ClaimedRow } from "../tenants/claim.ts";
import { randomUUID } from "node:crypto";
import { createPgPool, withPgTransaction, type Rows } from "../persistence/pg-pool.ts";
import { foldPrincipalId } from "../directory/person.ts";
import { ensureUserIn } from "../identity/user-store.ts";
import { scopeId, type ScopeId } from "../types.ts";
import type { Icon } from "../util/icon.ts";
import type { PersonaRole } from "./persona-schema.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallowAs } from "../util/errors.ts";
import { PERSONA_ROLES } from "./persona-schema.ts";

export interface Persona {
  id: string;
  name: string;
  description: string;
  instructions: string;
  icon?: Icon;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

interface PersonaVersionMeta {
  version: number;
  restoredFrom?: number;
  editedBy: string;
  editedAt: number;
}

export interface PersonaVersion extends PersonaVersionMeta {
  name: string;
  description: string;
  instructions: string;
  icon?: Icon;
}

export interface PersonaVersionPage {
  versions: Array<PersonaVersion | PersonaVersionMeta>;
  more: boolean;
}

export interface PersonaAccess {
  scopeId: ScopeId;
  role: PersonaRole;
  grantedBy: string;
  grantedAt: number;
  pinned?: boolean;
}

export interface PersonaAccessEntry {
  scopeId: ScopeId;
  role: PersonaRole;
  pinned?: boolean;
}

export function chatAccess(recipient: string): PersonaAccessEntry {
  return { scopeId: scopeId("persona", recipient), role: "read" };
}

export class PersonaAccessInvalid extends Error {}

export type PersonaSummary = Pick<Persona, "id" | "name" | "description">;

export interface PersonaFields {
  name?: string;
  description?: string;
  instructions?: string;
  icon?: Icon | null;
}

export interface PersonaStore {
  claimTenants?(): Promise<ClaimedRow[]>;
  create(
    input: PersonaFields & { name: string },
    access: ReadonlyArray<PersonaAccessEntry>,
    by: string,
  ): Promise<Persona>;
  get(id: string): Promise<Persona | null>;
  update(id: string, fields: PersonaFields, by: string, restoredFrom?: number): Promise<Persona | null>;
  versions(id: string, page: { before?: number; limit: number; full?: boolean }): Promise<PersonaVersionPage>;
  version(id: string, version: number): Promise<PersonaVersion | null>;
  remove(tenant: Tenant, id: string): Promise<boolean>;
  access(id: string): Promise<PersonaAccess[]>;
  addChatAccess(tenant: Tenant, id: string, recipient: string, by: string): Promise<boolean>;
  shareRoster(tenant: Tenant, id: string, channel: string, sessionId?: string): Promise<void>;
  replaceAccess(id: string, access: ReadonlyArray<PersonaAccessEntry>, by: string): Promise<void>;
  pinnedIn(scopes: readonly ScopeId[]): Promise<Map<ScopeId, string>>;
  sharedGrantees(tenant: Tenant, id?: string): Promise<{ scopes: ScopeId[]; roster: Map<string, string[]> }>;
  roles(grantees: readonly ScopeId[], id?: string): Promise<Map<string, PersonaRole>>;
  listFor(grantees: readonly ScopeId[], readable?: string[]): Promise<Array<Persona & { role: PersonaRole }>>;
  summariesFor(tenant: Tenant, grantees: readonly ScopeId[], readable?: string[]): Promise<PersonaSummary[]>;
  consultation(
    tenant: Tenant,
    ref: string,
    sources: readonly ScopeId[],
    relay?: ScopeId,
  ): Promise<{ id: string; direct: boolean } | undefined>;
  ownerGrants(): Promise<Array<{ personaId: string; scopeId: ScopeId | null }>>;
  addOwner(id: string, owner: ScopeId, by: string): Promise<void>;
  neverIconed(tenant: Tenant): Promise<Persona[]>;
  fillIcon(tenant: Tenant, id: string, icon: Icon): Promise<boolean>;
}

const USE_ROLE_LIST = PERSONA_ROLES.map((role) => `'${role}'`).join(", ");
const USE_ROLES = `role IN (${USE_ROLE_LIST})`;
const BEST_ROLE = `(ARRAY[${USE_ROLE_LIST}])[MAX(array_position(ARRAY[${USE_ROLE_LIST}], role))]`;

const PERSONA_SELECT = `SELECT p.*, u.primary_alias AS created_by_alias,
    (SELECT MAX(v.version) FROM persona_versions v WHERE v.persona_id = p.id) AS version
  FROM personas p JOIN users u ON u.id = p.created_by`;

const VERSION_SELECT = (columns: string) =>
  `SELECT ${columns}, u.primary_alias AS edited_by_alias FROM persona_versions v JOIN users u ON u.id = v.edited_by`;

const RECORD_VERSION = `INSERT INTO persona_versions
    (persona_id, version, name, description, instructions, icon, restored_from, edited_by, edited_at)
  SELECT p.id, COALESCE((SELECT MAX(version) FROM persona_versions WHERE persona_id = p.id), 0) + 1,
         p.name, p.description, p.instructions, p.icon, $2, $3, p.updated_at
    FROM personas p WHERE p.id = $1`;

const NEVER_ICONED = `p.icon IS NULL
  AND NOT EXISTS (SELECT 1 FROM persona_versions v WHERE v.persona_id = p.id AND v.icon IS NOT NULL)`;

const ms = (value: unknown): number => new Date(value as string).getTime();

function toPersona(r: Rows[number]): Persona {
  return {
    id: r.id as string,
    name: r.name as string,
    description: r.description as string,
    instructions: r.instructions as string,
    ...(r.icon ? { icon: r.icon as Icon } : {}),
    version: Number(r.version),
    createdBy: r.created_by_alias as string,
    createdAt: ms(r.created_at),
    updatedAt: ms(r.updated_at),
  };
}

function toVersionMeta(r: Rows[number]): PersonaVersionMeta {
  return {
    version: Number(r.version),
    ...(r.restored_from != null ? { restoredFrom: Number(r.restored_from) } : {}),
    editedBy: r.edited_by_alias as string,
    editedAt: ms(r.edited_at),
  };
}

function toVersion(r: Rows[number]): PersonaVersion {
  return {
    ...toVersionMeta(r),
    name: r.name as string,
    description: r.description as string,
    instructions: r.instructions as string,
    ...(r.icon ? { icon: r.icon as Icon } : {}),
  };
}

async function upsertAccessRows(
  db: { query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }> },
  personaId: string,
  access: ReadonlyArray<PersonaAccessEntry>,
  user: string,
): Promise<void> {
  if (!access.length) return;
  const bots = access.flatMap(({ scopeId }) =>
    scopeId.startsWith("persona:") ? [scopeId.slice("persona:".length)] : [],
  );
  if (bots.length) {
    const found = await db.query("SELECT id FROM personas WHERE id = ANY($1) AND id <> $2 FOR KEY SHARE", [
      bots,
      personaId,
    ]);
    if (found.rowCount !== bots.length) throw new PersonaAccessInvalid("share with an existing bot other than itself");
  }
  await db.query(
    `INSERT INTO persona_access (persona_id, grantee_scope_id, role, pinned, granted_by)
     SELECT $1, s, r, p, $5
     FROM UNNEST($2::text[], $3::text[], $4::boolean[]) AS t(s, r, p)
     ON CONFLICT (tenant_id, persona_id, grantee_scope_id) DO UPDATE
       SET role = EXCLUDED.role, pinned = EXCLUDED.pinned, granted_by = EXCLUDED.granted_by, granted_at = now()
       WHERE (persona_access.role, persona_access.pinned) IS DISTINCT FROM (EXCLUDED.role, EXCLUDED.pinned)`,
    [
      personaId,
      access.map((entry) => entry.scopeId),
      access.map((entry) => entry.role),
      access.map((entry) => entry.pinned === true),
      user,
    ],
  );
}

async function withPinConflictLookup<T>(
  q: (sql: string, params?: unknown[]) => Promise<Rows>,
  personaId: string,
  access: ReadonlyArray<PersonaAccessEntry>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (e: unknown) {
    if ((e as { constraint?: string }).constraint !== "persona_access_one_pin") throw e;
    const pinnedScopes = access.filter((entry) => entry.pinned === true).map((entry) => entry.scopeId);
    const rows =
      pinnedScopes.length > 1
        ? await q(
            "SELECT grantee_scope_id FROM persona_access WHERE grantee_scope_id = ANY($1) AND pinned AND persona_id <> $2 LIMIT 1",
            [pinnedScopes, personaId],
          ).catch(swallowAs("persona access: lookup pinned conflict", []))
        : [];
    const scope = rows[0]?.grantee_scope_id ?? pinnedScopes[0] ?? access[0]!.scopeId;
    throw new PersonaAccessInvalid(`${scope} already has another persona pinned; unpin it there first`, { cause: e });
  }
}

export function createPostgresPersonaStore(connectionString: string, opts: { id?: () => string } = {}): PersonaStore {
  const pg = createPgPool(connectionString);
  const { q, pool } = pg;
  const nextId = opts.id ?? randomUUID;
  return {
    claimTenants: () => claimRows({ q }, "claim_persona_tenants"),
    async create(input, access, by) {
      if (!access.some((entry) => entry.role === "owner"))
        throw new PersonaAccessInvalid("a persona needs at least one owner");
      const id = nextId();
      return withPinConflictLookup(q, id, access, async () =>
        withPgTransaction(await pool(), async (db) => {
          const user = await ensureUserIn(db, foldPrincipalId(by));
          await db.query(
            `INSERT INTO personas (id, name, description, instructions, icon, created_by)
             VALUES ($1, btrim($2), $3, $4, $5, $6)`,
            [id, input.name, input.description ?? "", input.instructions ?? "", input.icon ?? null, user],
          );
          await upsertAccessRows(db, id, access, user);
          await db.query(RECORD_VERSION, [id, null, user]);
          return toPersona((await db.query(`${PERSONA_SELECT} WHERE p.id = $1`, [id])).rows[0]!);
        }),
      );
    },
    async get(id) {
      const rows = await q(`${PERSONA_SELECT} WHERE p.id = $1`, [id]);
      return rows[0] ? toPersona(rows[0]) : null;
    },
    async update(id, fields, by, restoredFrom) {
      return withPgTransaction(await pool(), async (db) => {
        const user = await ensureUserIn(db, foldPrincipalId(by));
        const changed = await db.query(
          `UPDATE personas SET
             name = COALESCE(btrim($2), name),
             description = COALESCE($3, description),
             instructions = COALESCE($4, instructions),
             icon = CASE WHEN $5 THEN $6::jsonb ELSE icon END,
             updated_at = now()
           WHERE id = $1
             AND (name, description, instructions, icon::text) IS DISTINCT FROM
                 (COALESCE(btrim($2), name), COALESCE($3, description), COALESCE($4, instructions),
                  CASE WHEN $5 THEN $6::jsonb ELSE icon END::text)
           RETURNING id`,
          [
            id,
            fields.name ?? null,
            fields.description ?? null,
            fields.instructions ?? null,
            fields.icon !== undefined,
            fields.icon ? JSON.stringify(fields.icon) : null,
          ],
        );
        if (changed.rows.length) await db.query(RECORD_VERSION, [id, restoredFrom ?? null, user]);
        const rows = (await db.query(`${PERSONA_SELECT} WHERE p.id = $1`, [id])).rows;
        return rows[0] ? toPersona(rows[0]) : null;
      });
    },
    async versions(id, page) {
      const rows = await q(
        `${VERSION_SELECT(page.full ? "v.*" : "v.version, v.restored_from, v.edited_at")}
         WHERE v.persona_id = $1 AND ($2::int IS NULL OR v.version < $2)
         ORDER BY v.version DESC LIMIT $3`,
        [id, page.before ?? null, page.limit + 1],
      );
      return {
        versions: rows.slice(0, page.limit).map(page.full ? toVersion : toVersionMeta),
        more: rows.length > page.limit,
      };
    },
    async version(id, version) {
      const rows = await q(`${VERSION_SELECT("v.*")} WHERE v.persona_id = $1 AND v.version = $2`, [id, version]);
      return rows[0] ? toVersion(rows[0]) : null;
    },
    async remove(tenant, id) {
      return pg.forTenant(tenant).transaction(async (db) => {
        const removed = await db.query("DELETE FROM personas WHERE tenant_id = $1 AND id = $2", [tenant.id, id]);
        if (!removed.rowCount) return false;
        await db.query("DELETE FROM persona_access WHERE tenant_id = $1 AND grantee_scope_id = $2", [
          tenant.id,
          `persona:${id}`,
        ]);
        return true;
      });
    },
    async access(id) {
      const rows = await q(
        `SELECT a.*, u.primary_alias AS granted_by_alias FROM persona_access a JOIN users u ON u.id = a.granted_by
          WHERE a.persona_id = $1 ORDER BY array_position(ARRAY[${USE_ROLE_LIST}], a.role) DESC NULLS LAST, a.grantee_scope_id`,
        [id],
      );
      return rows.map((r) => ({
        scopeId: r.grantee_scope_id as ScopeId,
        role: r.role as PersonaRole,
        grantedBy: r.granted_by_alias as string,
        grantedAt: ms(r.granted_at),
        ...(r.pinned ? { pinned: true } : {}),
      }));
    },
    async shareRoster(tenant, id, channel, sessionId) {
      await pg.forTenant(tenant).q(
        `INSERT INTO persona_roster_shares (tenant_id, persona_id, channel_id, assignment_session_id)
         SELECT tenant_id, id, $3, $4 FROM personas WHERE tenant_id = $1 AND id = $2
           AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM sessions WHERE tenant_id = $1 AND id = $4 AND persona_id = $2 AND scope_id = 'channel:' || $3 FOR SHARE))
         ON CONFLICT DO NOTHING`,
        [tenant.id, id, channel, sessionId ?? null],
      );
    },
    async addChatAccess(tenant, id, recipient, by) {
      const grant = chatAccess(recipient);
      return pg.forTenant(tenant).transaction(async (db) => {
        const user = await ensureUserIn(db, foldPrincipalId(by));
        const { rowCount } = await db.query(
          `WITH recipient AS (SELECT id FROM personas WHERE tenant_id = $4 AND id = $5 FOR KEY SHARE),
           grant_chat AS (INSERT INTO persona_access (tenant_id, persona_id, grantee_scope_id, role, granted_by)
             SELECT $4, $1, $2, $6, $3 FROM recipient ON CONFLICT DO NOTHING)
           SELECT id FROM recipient`,
          [id, grant.scopeId, user, tenant.id, recipient, grant.role],
        );
        return rowCount === 1;
      });
    },
    async replaceAccess(id, access, by) {
      if (!access.some((entry) => entry.role === "owner"))
        throw new PersonaAccessInvalid("a persona needs at least one owner");
      await withPinConflictLookup(q, id, access, async () =>
        withPgTransaction(await pool(), async (db) => {
          await db.query("SELECT 1 FROM personas WHERE id = $1 FOR UPDATE", [id]);
          const user = await ensureUserIn(db, foldPrincipalId(by));
          const kept = access.map((entry) => entry.scopeId);
          await db.query("DELETE FROM persona_access WHERE persona_id = $1 AND NOT (grantee_scope_id = ANY($2))", [
            id,
            kept,
          ]);
          await upsertAccessRows(db, id, access, user);
        }),
      );
    },
    async pinnedIn(scopes) {
      if (!scopes.length) return new Map();
      const rows = await q(
        `SELECT grantee_scope_id, persona_id FROM persona_access
          WHERE grantee_scope_id = ANY($1) AND pinned AND ${USE_ROLES}`,
        [[...new Set(scopes)]],
      );
      return new Map(rows.map((r) => [r.grantee_scope_id as ScopeId, r.persona_id as string]));
    },
    async sharedGrantees(tenant, id) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT DISTINCT grantee_scope_id, NULL AS persona_id, NULL::text[] AS channels FROM persona_access
          WHERE tenant_id = $1 AND ($2::text IS NULL OR persona_id = $2) AND ${USE_ROLES}
            AND (starts_with(grantee_scope_id, 'channel:') OR starts_with(grantee_scope_id, 'group:'))
         UNION ALL
         SELECT NULL, persona_id, array_agg(DISTINCT channel_id) FROM persona_roster_shares
          WHERE tenant_id = $1 AND ($2 IS NULL OR persona_id = $2) GROUP BY persona_id`,
        [tenant.id, id ?? null],
      );
      const scopes: ScopeId[] = [];
      const roster = new Map<string, string[]>();
      for (const r of rows) {
        if (r.grantee_scope_id) scopes.push(r.grantee_scope_id as ScopeId);
        else roster.set(r.persona_id as string, r.channels as string[]);
      }
      return { scopes, roster };
    },
    async roles(grantees, id) {
      const rows = await q(
        `SELECT persona_id, ${BEST_ROLE} AS role FROM persona_access
          WHERE grantee_scope_id = ANY($1) AND ${USE_ROLES} AND ($2::text IS NULL OR persona_id = $2)
          GROUP BY persona_id`,
        [[...new Set(grantees)], id ?? null],
      );
      return new Map(rows.map((r) => [r.persona_id as string, r.role as PersonaRole]));
    },
    async listFor(grantees, readable = []) {
      const rows = await q(
        `WITH best AS (SELECT persona_id, ${BEST_ROLE} AS role FROM (
                  SELECT persona_id, role FROM persona_access WHERE grantee_scope_id = ANY($1) AND ${USE_ROLES}
                  UNION ALL SELECT unnest($2::text[]), 'read') grants GROUP BY persona_id)
         SELECT p.*, u.primary_alias AS created_by_alias, best.role,
           ARRAY(SELECT a.persona_id FROM persona_access a JOIN best visible ON visible.persona_id = a.persona_id
                 WHERE a.grantee_scope_id = 'persona:' || p.id ORDER BY a.persona_id) AS chat_bots
           FROM best
           JOIN personas p ON p.id = best.persona_id
           JOIN users u ON u.id = p.created_by
          ORDER BY lower(p.name), p.id`,
        [[...new Set(grantees)], readable],
      );
      return rows.map((r) => ({ ...toPersona(r), role: r.role as PersonaRole, chatBots: r.chat_bots as string[] }));
    },
    async summariesFor(tenant, grantees, readable = []) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT p.id, p.name, p.description
           FROM (SELECT persona_id FROM persona_access
                  WHERE tenant_id = $1 AND grantee_scope_id = ANY($2) AND ${USE_ROLES}
                  UNION SELECT unnest($3::text[])) a
           JOIN personas p ON p.tenant_id = $1 AND p.id = a.persona_id ORDER BY lower(p.name), p.id`,
        [tenant.id, [...new Set(grantees)], readable],
      );
      return rows.map((r) => ({ id: r.id as string, name: r.name as string, description: r.description as string }));
    },
    async consultation(tenant, ref, sources, relay) {
      const id = ref.startsWith("persona:") ? ref.slice("persona:".length) : ref;
      const rows = await pg.forTenant(tenant).q(
        `SELECT p.id, bool_or(a.grantee_scope_id = ANY($2)) AS direct FROM persona_access a
         JOIN personas p ON p.tenant_id = a.tenant_id AND p.id = a.persona_id
         WHERE a.tenant_id = $1 AND ${USE_ROLES} AND (a.grantee_scope_id = ANY($2) OR a.grantee_scope_id = $3)
           AND (p.id = $4 OR lower(p.name) = lower($5))
         GROUP BY p.id ORDER BY (p.id = $4) DESC LIMIT 2`,
        [tenant.id, sources, relay ?? null, id, ref],
      );
      const first = rows[0];
      return first && (rows.length === 1 || first.id === id)
        ? { id: first.id as string, direct: first.direct === true }
        : undefined;
    },
    async ownerGrants() {
      const rows = await q(
        `SELECT p.id AS persona_id, a.grantee_scope_id FROM personas p LEFT JOIN persona_access a
           ON a.tenant_id = p.tenant_id AND a.persona_id = p.id AND a.role = 'owner' ORDER BY p.id, a.grantee_scope_id`,
      );
      return rows.map((r) => ({ personaId: r.persona_id as string, scopeId: r.grantee_scope_id as ScopeId | null }));
    },
    async addOwner(id, owner, by) {
      await withPgTransaction(await pool(), async (db) => {
        const user = await ensureUserIn(db, foldPrincipalId(by));
        await db.query(
          `INSERT INTO persona_access (persona_id, grantee_scope_id, role, granted_by) VALUES ($1, $2, 'owner', $3)
           ON CONFLICT (tenant_id, persona_id, grantee_scope_id) DO UPDATE
             SET role = 'owner', granted_by = EXCLUDED.granted_by, granted_at = now()
             WHERE persona_access.role <> 'owner'`,
          [id, owner, user],
        );
      });
    },
    async neverIconed(tenant) {
      const rows = await pg
        .forTenant(tenant)
        .q(`${PERSONA_SELECT} WHERE p.tenant_id = $1 AND ${NEVER_ICONED} ORDER BY p.created_at, p.id`, [tenant.id]);
      return rows.map(toPersona);
    },
    async fillIcon(tenant, id, icon) {
      return pg.forTenant(tenant).transaction(async (db) => {
        const filled = await db.query(
          `UPDATE personas p SET icon = $3::jsonb, updated_at = now() WHERE p.tenant_id = $1 AND p.id = $2 AND ${NEVER_ICONED} RETURNING created_by`,
          [tenant.id, id, JSON.stringify(icon)],
        );
        if (filled.rows[0]) await db.query(RECORD_VERSION, [id, null, filled.rows[0].created_by]);
        return filled.rows.length > 0;
      });
    },
  };
}
