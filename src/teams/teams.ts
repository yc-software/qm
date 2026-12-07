import { foldPrincipalId, personIds, personKey } from "../directory/person.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import type { SharingPosture } from "../resolution/sharing-posture.ts";
import type { Conversation, Principal, ScopeId } from "../types.ts";
import { scopeId } from "../types.ts";
import type { Tenant } from "../tenants/context.ts";

interface Team {
  id: string;
  name: string;
  isolatedInOpen: boolean;
  rooms: ScopeId[];
  memberCount: number;
}

export interface TurnTeam {
  id: string;
  name: string;
  isolatedInOpen: boolean;
  configured: boolean;
  present: ReadonlySet<string>;
}

export interface TeamChange {
  id: string;
  remove?: boolean;
  name?: string;
  isolatedInOpen?: boolean;
  addMembers?: readonly string[];
  addAdmins?: readonly string[];
  drop?: readonly string[];
  addRooms?: readonly ScopeId[];
  dropRooms?: readonly ScopeId[];
}

interface TeamSummary {
  id: string;
  name: string;
  memberCount: number;
}

export interface TeamStore {
  list(tenant: Tenant): Promise<Team[]>;
  listSummaries(tenant: Tenant, query?: string, limit?: number): Promise<TeamSummary[]>;
  forTurn(tenant: Tenant, scope: ScopeId, principalIds: readonly string[]): Promise<TurnTeam[]>;
  isMember(tenant: Tenant, principalId: string, teamId: string): Promise<boolean>;
  memberTeams(tenant: Tenant, principalId: string, teamIds: readonly string[]): Promise<Set<string>>;
  memberPrincipalIds(tenant: Tenant, teamIds: readonly string[]): Promise<string[]>;
  namesByIds(tenant: Tenant, teamIds: readonly string[]): Promise<Map<string, string>>;
  apply(tenant: Tenant, change: TeamChange, actorId: string): Promise<void>;
}

const keysOf = (id: string) => personIds(id).map(foldPrincipalId);
export const onTeam = (team: TurnTeam, principalId: string) => keysOf(principalId).some((k) => team.present.has(k));

export function createPostgresTeamStore(
  connectionString: string,
  flags: Pick<FeatureFlagStore, "enabled">,
  orgScope: ScopeId,
): TeamStore {
  const pg = createPgPool(connectionString);
  const enabled = () => flags.enabled("team_scopes", orgScope);
  async function memberTeams(tenant: Tenant, principalId: string, teamIds: readonly string[]): Promise<Set<string>> {
    if (!teamIds.length || !(await enabled())) return new Set();
    const rows = await pg
      .forTenant(tenant)
      .q(
        "SELECT DISTINCT team_id FROM team_members WHERE tenant_id = $1 AND team_id = ANY($2) AND principal_id = ANY($3)",
        [tenant.id, [...new Set(teamIds)], keysOf(principalId)],
      );
    return new Set(rows.map((r) => r.team_id as string));
  }

  return {
    async list(tenant) {
      if (!(await enabled())) return [];
      const rows = await pg.forTenant(tenant).q(
        `SELECT t.team_id, t.name, t.isolated_in_open,
           (SELECT count(*)::int FROM team_members m WHERE m.tenant_id = t.tenant_id AND m.team_id = t.team_id) AS member_count,
           COALESCE((SELECT array_agg(r.scope_id ORDER BY r.scope_id) FROM team_rooms r
             WHERE r.tenant_id = t.tenant_id AND r.team_id = t.team_id), '{}') AS rooms
         FROM teams t WHERE t.tenant_id = $1 ORDER BY t.team_id`,
        [tenant.id],
      );
      return rows.map((r) => ({
        id: r.team_id as string,
        name: r.name as string,
        isolatedInOpen: r.isolated_in_open as boolean,
        rooms: r.rooms as ScopeId[],
        memberCount: r.member_count as number,
      }));
    },
    async listSummaries(tenant, query = "", limit) {
      if (!(await enabled())) return [];
      const term = query.trim().toLowerCase();
      const bounded = limit !== undefined && Number.isSafeInteger(limit) && limit > 0;
      const rows = await pg.forTenant(tenant).q(
        `SELECT t.team_id, t.name, count(m.principal_id)::int AS member_count
         FROM teams t
         LEFT JOIN team_members m ON m.tenant_id = t.tenant_id AND m.team_id = t.team_id
         WHERE t.tenant_id = $1
           AND ($2 = '' OR strpos(lower(t.name), $2) > 0 OR strpos(lower(t.team_id), $2) > 0)
         GROUP BY t.tenant_id, t.team_id, t.name
         ORDER BY
           CASE
             WHEN $2 = '' THEN 0
             WHEN lower(t.name) = $2 THEN 0
             WHEN starts_with(lower(t.name), $2) THEN 1
             ELSE 2
           END,
           lower(t.name),
           t.team_id${bounded ? " LIMIT $3" : ""}`,
        bounded ? [tenant.id, term, limit] : [tenant.id, term],
      );
      return rows.map((r) => ({
        id: r.team_id as string,
        name: r.name as string,
        memberCount: r.member_count as number,
      }));
    },
    async forTurn(tenant, scope, principalIds) {
      if (!(await enabled())) return [];
      const rows = await pg.forTenant(tenant).q(
        `SELECT t.team_id, t.name, t.isolated_in_open,
           EXISTS (SELECT 1 FROM team_rooms r
             WHERE r.tenant_id = t.tenant_id AND r.team_id = t.team_id AND r.scope_id = $2) AS configured,
           array_agg(m.principal_id) AS present
         FROM team_members m JOIN teams t ON t.tenant_id = m.tenant_id AND t.team_id = m.team_id
         WHERE m.tenant_id = $1 AND m.principal_id = ANY($3)
         GROUP BY t.tenant_id, t.team_id ORDER BY t.team_id`,
        [tenant.id, scope, [...new Set(principalIds.flatMap(keysOf))]],
      );
      return rows.map((r) => ({
        id: r.team_id as string,
        name: r.name as string,
        isolatedInOpen: r.isolated_in_open as boolean,
        configured: r.configured as boolean,
        present: new Set(r.present as string[]),
      }));
    },
    async isMember(tenant, principalId, teamId) {
      return (await memberTeams(tenant, principalId, [teamId])).has(teamId);
    },
    memberTeams,
    async memberPrincipalIds(tenant, teamIds) {
      if (!teamIds.length || !(await enabled())) return [];
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT DISTINCT principal_id FROM team_members WHERE tenant_id = $1 AND team_id = ANY($2)", [
          tenant.id,
          [...new Set(teamIds)],
        ]);
      return rows.map((r) => r.principal_id as string);
    },
    async namesByIds(tenant, teamIds) {
      if (!teamIds.length || !(await enabled())) return new Map();
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT team_id, name FROM teams WHERE tenant_id = $1 AND team_id = ANY($2)", [
          tenant.id,
          [...new Set(teamIds)],
        ]);
      return new Map(rows.map((r) => [r.team_id as string, r.name as string]));
    },
    async apply(tenant, c, actorId) {
      const now = Date.now();
      await pg.forTenant(tenant).transaction(async (db) => {
        if (c.remove) {
          await db.query("DELETE FROM teams WHERE tenant_id = $1 AND team_id = $2", [tenant.id, c.id]);
          return;
        }
        await db.query(
          `INSERT INTO teams (tenant_id, team_id, name, isolated_in_open, created_by, created_at)
           VALUES ($1, $2, COALESCE($3, $2), COALESCE($4, FALSE), $5, $6)
           ON CONFLICT (tenant_id, team_id) DO UPDATE SET
             name = COALESCE($3, teams.name),
             isolated_in_open = COALESCE($4, teams.isolated_in_open)`,
          [tenant.id, c.id, c.name ?? null, c.isolatedInOpen ?? null, actorId, now],
        );
        const people = [
          ...(c.addMembers ?? []).map((p) => [personKey(p), "member"]),
          ...(c.addAdmins ?? []).map((p) => [personKey(p), "admin"]),
        ];
        if (people.length)
          await db.query(
            `INSERT INTO team_members (tenant_id, team_id, principal_id, role, added_by, added_at)
             SELECT $1, $2, p, r, $5, $6 FROM unnest($3::text[], $4::text[]) AS x(p, r)
             ON CONFLICT (tenant_id, team_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
            [tenant.id, c.id, people.map(([p]) => p), people.map(([, r]) => r), actorId, now],
          );
        if (c.drop?.length)
          await db.query("DELETE FROM team_members WHERE tenant_id = $1 AND team_id = $2 AND principal_id = ANY($3)", [
            tenant.id,
            c.id,
            c.drop.map(personKey),
          ]);
        if (c.addRooms?.length)
          await db.query(
            "INSERT INTO team_rooms (tenant_id, team_id, scope_id) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING",
            [tenant.id, c.id, c.addRooms],
          );
        if (c.dropRooms?.length)
          await db.query("DELETE FROM team_rooms WHERE tenant_id = $1 AND team_id = $2 AND scope_id = ANY($3)", [
            tenant.id,
            c.id,
            c.dropRooms,
          ]);
      });
    },
  };
}

export function teamsForTurn(
  teams: readonly TurnTeam[],
  turn: { scope: ScopeId; actorId: string; audience: readonly Principal[]; posture: SharingPosture },
): { teamIds: string[]; note?: string } {
  const ownScope = turn.scope === scopeId("personal", turn.actorId);
  const everyoneOn = (t: TurnTeam) => turn.audience.length > 0 && turn.audience.every((p) => onTeam(t, p.id));
  const applies = teams.filter(
    (t) =>
      onTeam(t, turn.actorId) &&
      (ownScope || t.configured || everyoneOn(t) || (turn.posture === "open" && !t.isolatedInOpen)),
  );
  const teamIds = applies.map((t) => t.id);
  if (teamIds.length < 2) return { teamIds };
  const configured = applies.filter((t) => t.configured).length;
  const label = (t: TurnTeam) => `team:${t.id} (${t.name})${t.configured ? " — configured for this room" : ""}`;
  return {
    teamIds,
    note: [
      `Team scopes available in this turn: ${applies.map(label).join(", ")}.`,
      configured === 1
        ? "If two teams provide a credential or resource with the same name, use the team configured for this room."
        : "If two teams provide a credential or resource with the same name, ask which team to use before acting.",
    ].join(" "),
  };
}

export async function scopeTeamsToTurn<
  T extends { actor: Principal; conversation: Conversation; conversationHeader?: string },
>(
  tenant: Tenant,
  input: T,
  deps: {
    teams?: TeamStore;
    config?: { resolveSharingPostureDurable(personalId: ScopeId, targetId: ScopeId): Promise<SharingPosture> };
  },
  external: boolean,
): Promise<T> {
  if (external || !deps.teams) return input;
  const { actor, conversation } = input;
  const scope = conversationScope(conversation, actor.id);
  const rows = await deps.teams.forTurn(tenant, scope, [actor.id, ...conversation.audience.map((p) => p.id)]);
  if (!rows.length) return input;
  const posture = (await deps.config?.resolveSharingPostureDurable(scopeId("personal", actor.id), scope)) ?? "isolated";
  const { teamIds, note } = teamsForTurn(rows, { scope, actorId: actor.id, audience: conversation.audience, posture });
  if (!teamIds.length) return input;
  const stamp = (p: Principal): Principal => {
    const own = rows.filter((t) => teamIds.includes(t.id) && onTeam(t, p.id)).map((t) => t.id);
    return p.type === "internal" && own.length ? { ...p, teamIds: [...new Set([...(p.teamIds ?? []), ...own])] } : p;
  };
  const header = [input.conversationHeader?.trim(), note].filter(Boolean).join("\n\n");
  return {
    ...input,
    actor: stamp(actor),
    conversation: { ...conversation, audience: conversation.audience.map(stamp), teamIds },
    ...(header ? { conversationHeader: header } : {}),
  };
}
