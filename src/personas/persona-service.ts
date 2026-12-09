import type { ScopedConfigStore } from "../resolution/config-store.ts";
import { foldPrincipalId, personIds, samePerson } from "../directory/person.ts";
import { ICON_HINT, validIcon } from "../util/icon.ts";
import type { TeamStore } from "../teams/teams.ts";
import type { Keychain } from "../credentials/keychain.ts";
import {
  actingScope,
  actsAsScope,
  canonicalScopeId,
  isSharedScope,
  isSystemActor,
  parseScopeId,
  personaSlackAccount,
  scopeId,
  wornPersona,
} from "../types.ts";
import type { ScopeId, Session, WornPersona } from "../types.ts";
import { recordErrorInBinding, type ErrorLog } from "../admin/error-log.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { PERSONA_ROLES, activeHolder, atLeast, type PersonaRole } from "./persona-schema.ts";
import {
  PersonaChannelPinned,
  PersonaOwnerRequired,
  type PersonaAccessEntry,
  type Persona,
  type PersonaAccess,
  type PersonaFields,
  type PersonaStore,
  type PersonaSummary,
  type PersonaVersionPage,
} from "./persona-store.ts";
import { ambientTenant, type Tenant } from "../tenants/context.ts";
import { resolveBranding } from "../resolution/branding.ts";
import { MAX_BRIEF_CHARS, suggestPersona, type PersonaSuggestion, type SuggestModel } from "./persona-suggest.ts";
import { routePersona } from "./persona-route.ts";

const personaScope = (id: string): ScopeId => scopeId("persona", id);

export function ownPersonaId(principalId: string): string | undefined {
  const scope = actingScope(principalId);
  if (!scope) return undefined;
  const { kind, ref } = parseScopeId(scope);
  return kind === "persona" && ref ? ref : undefined;
}

export interface PersonaView extends Persona {
  role: PersonaRole;
}

interface PersonaDetail extends PersonaView {
  access: PersonaAccess[];
  credentials: Array<{ grantId: string; service: string; ownerId: string }>;
}

export type PersonaResult<T> =
  { status: "ok"; value: T } | { status: "not_found" | "forbidden" } | { status: "invalid"; message: string };

export interface PersonaForTurn {
  persona: Persona;
  scope: ScopeId;
  app?: string;
  pinned?: boolean;
  routedBy?: string;
}

export interface PersonaService {
  roles(principalId: string): Promise<Map<string, PersonaRole>>;
  role(
    principalId: string,
    personaId: string,
    contextScope?: ScopeId,
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaRole | null>;
  rolesFor(
    tenant: Tenant,
    principalIds: readonly string[],
    personaIds: readonly string[],
    contextScope?: ScopeId,
    opts?: { onlyScopes?: readonly ScopeId[] },
  ): Promise<Map<string, Map<string, PersonaRole>>>;
  get(id: string): Promise<Persona | null>;
  list(principalId: string, onlyScopes?: readonly ScopeId[]): Promise<PersonaResult<PersonaView[]>>;
  summaries(tenant: Tenant, principalId: string, contextScope?: ScopeId): Promise<PersonaSummary[]>;
  canAsk(tenant: Tenant, principalId: string, personaId: string, contextScope?: ScopeId): Promise<boolean>;
  hasAskable(tenant: Tenant, principalId: string, contextScope?: ScopeId): Promise<boolean>;
  askableFor(tenant: Tenant, principalId: string, contextScope?: ScopeId): Promise<PersonaSummary[]>;
  activeOwners(tenant: Tenant, personaId: string): Promise<string[]>;
  detail(principalId: string, id: string, onlyScopes?: readonly ScopeId[]): Promise<PersonaResult<PersonaDetail>>;
  validateAccess(access: unknown): { ok: true; entries: PersonaAccessEntry[] } | { ok: false; message: string };
  validateCreate(
    principalId: string,
    input: unknown,
  ): Promise<
    PersonaResult<{
      fields: PersonaFields & { name: string; description: string; instructions: string };
      access: PersonaAccessEntry[];
    }>
  >;
  create(principalId: string, input: unknown): Promise<PersonaResult<PersonaView>>;
  suggest(
    principalId: string,
    brief: unknown,
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaResult<PersonaSuggestion>>;
  route(tenant: Tenant, principalId: string, draft: unknown): Promise<PersonaResult<{ personaId: string | null }>>;
  fillMissingIcons(tenant: Tenant): Promise<number>;
  update(principalId: string, id: string, input: unknown): Promise<PersonaResult<PersonaView>>;
  remove(principalId: string, id: string, onRevoked: (grantId: string) => void): Promise<PersonaResult<true>>;
  versions(
    principalId: string,
    id: string,
    page: { before?: number; limit: number; full?: boolean },
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaResult<PersonaVersionPage>>;
  restore(principalId: string, id: string, version: number): Promise<PersonaResult<PersonaView>>;
  setAccess(principalId: string, id: string, access: unknown): Promise<PersonaResult<PersonaAccess[]>>;
  attachCredential(principalId: string, id: string, credentialId: unknown): Promise<PersonaResult<{ grantId: string }>>;
  detachCredential(
    principalId: string,
    id: string,
    grantId: string,
    onRevoked: (grantId: string) => void,
  ): Promise<PersonaResult<true>>;
  assign(
    principalId: string,
    session: Pick<Session, "id" | "scopeId" | "runtime">,
    personaId: string | null,
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaResult<(PersonaView & { sessionModelId?: string }) | null>>;
  startOnDefaultModel<S extends Pick<Session, "id" | "runtime">>(session: S, personaId: string): Promise<S>;
  adopt<S extends Pick<Session, "id" | "runtime">>(session: S, personaId: string): Promise<S>;
  pinnedIn(scopes: readonly ScopeId[]): Promise<Map<ScopeId, string>>;
  forTurn(
    personaId: string | undefined,
    actorId: string,
    contextScope: ScopeId,
  ): Promise<PersonaForTurn | string | null>;
}

export async function unsharedAppRefusal(
  personas: Pick<PersonaService, "role"> | undefined,
  turn: { surface?: string; personaId?: string },
  actorId: string,
  contextScope: ScopeId,
) {
  if (turn.surface !== "slack" || !turn.personaId) return undefined;
  if (!personas || (await personas.role(actorId, turn.personaId, contextScope))) return undefined;
  const reason = "I'm not shared with you, so I can't answer. One of my owners can give you access.";
  return { status: "refused" as const, refusalKind: "persona_access" as const, reason };
}

const PERSONAS_HINT =
  "A persona changes your name, icon and instructions. Anyone can give one conversation a persona; an owner can pin one in a channel or group so every conversation there wears it (personas in /v1/apis). Skills list and search include the skills of personas the sender can use, with or without wearing one.";

const GRANTEE_KINDS = new Set(["personal", "team", "org", "channel", "group"]);

function validateAccessEntries(
  access: unknown,
  isActive: (principalId: string) => boolean,
  defaultOwner?: ScopeId,
): { ok: true; entries: PersonaAccessEntry[] } | { ok: false; message: string } {
  if (!Array.isArray(access)) return { ok: false, message: "access must be an array" };
  const entries: PersonaAccessEntry[] = [];
  for (const entry of access as unknown[]) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const raw = typeof e.scopeId === "string" ? e.scopeId.trim() : "";
    const parsed = parseScopeId(raw);
    if (!parsed.kind || !GRANTEE_KINDS.has(parsed.kind) || !parsed.ref)
      return {
        ok: false,
        message: `scopeId must be personal:, team:, org:, channel: or group: (got ${raw})`,
      };
    const target = canonicalScopeId(raw);
    if (!PERSONA_ROLES.includes(e.role as PersonaRole))
      return { ok: false, message: "role must be owner, write, read or ask" };
    if (isSharedScope(target) && e.role !== "read" && e.role !== "ask")
      return { ok: false, message: "a channel or group can only be given read or ask access" };
    if (e.pinned !== undefined && typeof e.pinned !== "boolean")
      return { ok: false, message: "pinned must be a boolean" };
    if (e.pinned && e.role === "ask") return { ok: false, message: "ask access cannot be pinned" };
    if (e.pinned && !isSharedScope(target)) return { ok: false, message: "only a channel or group can be pinned" };
    entries.push({ scopeId: target, role: e.role as PersonaRole, ...(e.pinned ? { pinned: true } : {}) });
  }
  if (new Set(entries.map((entry) => entry.scopeId)).size !== entries.length)
    return { ok: false, message: "each scope may appear once" };
  if (defaultOwner) {
    const own = entries.find((entry) => entry.scopeId === defaultOwner);
    if (!own) entries.unshift({ scopeId: defaultOwner, role: "owner" });
    else if (own.role !== "owner") return { ok: false, message: "the creator must have owner access on a new persona" };
  }
  if (!entries.some((entry) => entry.role === "owner"))
    return { ok: false, message: "a persona needs at least one owner" };
  const staysOwner = ({ scopeId: holder, role }: { scopeId: ScopeId; role: PersonaRole }) =>
    role === "owner" && activeHolder(holder, isActive);
  if (!entries.some(staysOwner)) return { ok: false, message: "a persona needs at least one active owner" };
  return { ok: true, entries };
}

function fieldsFrom(input: unknown, requireName: boolean): PersonaFields | string {
  if (!input || typeof input !== "object") return "expected an object";
  const body = input as Record<string, unknown>;
  const fields: PersonaFields = {};
  for (const key of ["name", "description", "instructions"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "string") return `${key} must be a string`;
    fields[key] = body[key];
  }
  if (fields.name !== undefined && !fields.name.trim()) return "name must not be empty";
  if (requireName && !fields.name) return "name required";
  if (body.icon !== undefined) {
    if (!validIcon(body.icon)) return ICON_HINT;
    fields.icon = body.icon;
  }
  return fields;
}

export function createPersonaService(deps: {
  store: PersonaStore;
  orgScope: ScopeId;
  teams?: Pick<TeamStore, "forTurn" | "memberPrincipalIds">;
  sessions: Pick<SessionStore, "setPersona" | "setRuntime">;
  isActive: (principalId: string) => boolean;
  orgMembers?: () => Promise<readonly string[]>;
  memberOf: (principalId: string, scopes: readonly ScopeId[]) => Promise<readonly ScopeId[]>;
  keychain?: Pick<Keychain, "grantsForScope" | "createGrant" | "revokeGrant">;
  config?: Pick<ScopedConfigStore, "getRuntimeSelectionDurable" | "getBrandingDurable">;
  suggestModel?: SuggestModel;
  routeModel?: SuggestModel;
  hasApp?: (personaId: string) => Promise<boolean>;
}): PersonaService {
  const { store } = deps;
  const pickIcon = async (fields: Pick<Persona, "name" | "description" | "instructions">) =>
    (await suggestPersona(deps.suggestModel, [fields.name, fields.description, fields.instructions].join("\n").trim()))
      .icon;

  const resolveTenant = (tenant?: Tenant) => tenant ?? ambientTenant();

  async function granteeScopes(
    principalId: string,
    contextScope?: ScopeId,
    tenant?: Tenant,
    id?: string,
    onlyScopes?: readonly ScopeId[],
    includeAsk = false,
  ): Promise<ScopeId[]> {
    const bound = resolveTenant(tenant);
    const activePerson = Boolean(principalId.trim()) && !isSystemActor(principalId) && deps.isActive(principalId);
    if (onlyScopes) return onlyScopes.filter((s) => isSharedScope(s) || (s === deps.orgScope && activePerson));
    const teams = activePerson ? ((await deps.teams?.forTurn(bound, "", [principalId])) ?? []) : [];
    const shared = await store.sharedGrantees(bound, id, includeAsk ? { includeAsk: true } : undefined);
    return [
      ...(activePerson ? personIds(principalId).map((id) => scopeId("personal", id)) : []),
      ...(activePerson ? [deps.orgScope] : []),
      ...teams.map((team) => scopeId("team", team.id)),
      ...(await deps.memberOf(principalId, shared)),
      ...(isSharedScope(contextScope) ? [contextScope!] : []),
    ];
  }

  function allowedOwnPersonaId(principalId: string, onlyScopes?: readonly ScopeId[]): string | undefined {
    const id = ownPersonaId(principalId);
    return id && (!onlyScopes || onlyScopes.includes(personaScope(id))) ? id : undefined;
  }

  async function listVisible(principalId: string, onlyScopes?: readonly ScopeId[]): Promise<PersonaView[]> {
    const grantees = await granteeScopes(principalId, undefined, undefined, undefined, onlyScopes);
    const rows = grantees.length ? await store.listFor(grantees) : [];
    const ownId = allowedOwnPersonaId(principalId, onlyScopes);
    if (!ownId || rows.some((row) => row.id === ownId)) return rows;
    const own = await store.get(ownId);
    return own ? [...rows, { ...own, role: "read" }] : rows;
  }

  async function role(
    principalId: string,
    personaId: string,
    contextScope?: ScopeId,
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaRole | null> {
    return (
      (
        await rolesFor(
          resolveTenant(),
          [principalId],
          [personaId],
          contextScope,
          onlyScopes ? { onlyScopes } : undefined,
        )
      )
        .get(foldPrincipalId(principalId))
        ?.get(personaId) ?? null
    );
  }

  async function guarded<T>(
    principalId: string,
    id: string,
    floor: PersonaRole,
    fn: (persona: Persona, role: PersonaRole) => Promise<PersonaResult<T>>,
    onlyScopes?: readonly ScopeId[],
  ): Promise<PersonaResult<T>> {
    const persona = await store.get(id);
    const held = persona ? await role(principalId, id, undefined, onlyScopes) : null;
    if (!persona || !held) return { status: "not_found" };
    if (!atLeast(held, floor)) return { status: "forbidden" };
    return fn(persona, held);
  }

  async function revoke(
    credentials: { ownerId: string; grantId: string }[],
    onRevoked: (grantId: string) => void,
  ): Promise<void> {
    for (const { ownerId, grantId } of credentials)
      if (await deps.keychain?.revokeGrant(ownerId, grantId)) onRevoked(grantId);
  }

  async function credentialsOf(id: string) {
    const grants = (await deps.keychain?.grantsForScope(personaScope(id), { includePersonGrants: true })) ?? [];
    return grants.map(({ grant, credential }) => ({
      grantId: grant.id,
      service: credential.service,
      ownerId: credential.ownerId,
    }));
  }

  async function startOnDefaultModel<S extends Pick<Session, "id" | "runtime">>(
    session: S,
    personaId: string,
  ): Promise<S> {
    if (session.runtime) return session;
    const modelId = (await deps.config?.getRuntimeSelectionDurable(personaScope(personaId)))?.modelId;
    if (!modelId) return session;
    await deps.sessions.setRuntime(session.id, { modelId });
    return { ...session, runtime: { modelId } };
  }

  async function adopt<S extends Pick<Session, "id" | "runtime">>(session: S, personaId: string): Promise<S> {
    await deps.sessions.setPersona(session.id, personaId);
    return startOnDefaultModel(session, personaId);
  }

  const validateCreate: PersonaService["validateCreate"] = async (principalId, input) => {
    const fields = fieldsFrom(input, true);
    if (typeof fields === "string") return { status: "invalid", message: fields };
    const creatorScope = scopeId("personal", principalId);
    const rawAccess = (input as Record<string, unknown>).access;
    const checked = validateAccessEntries(rawAccess ?? [], deps.isActive, creatorScope);
    if (!checked.ok) return { status: "invalid", message: checked.message };
    return {
      status: "ok",
      value: {
        fields: { description: "", instructions: "", ...fields, name: fields.name! },
        access: checked.entries,
      },
    };
  };

  async function rolesFor(
    tenant: Tenant,
    principalIds: readonly string[],
    personaIds: readonly string[],
    contextScope?: ScopeId,
    opts?: { onlyScopes?: readonly ScopeId[] },
  ): Promise<Map<string, Map<string, PersonaRole>>> {
    const uniquePersonas = [...new Set(personaIds)];
    const byKey = new Map<string, string>();
    for (const id of principalIds) {
      const key = foldPrincipalId(id);
      if (key && !byKey.has(key)) byKey.set(key, id);
    }
    const result = new Map<string, Map<string, PersonaRole>>();
    if (!uniquePersonas.length || !byKey.size) return result;
    const grants = await store.grantsForPersonas(tenant, uniquePersonas);
    const activeEntries = [...byKey.entries()].filter(
      ([, id]) => Boolean(id.trim()) && !isSystemActor(id) && deps.isActive(id),
    );
    const activeKeys = new Set(activeEntries.map(([key]) => key));
    const onlyScopes = opts?.onlyScopes ? new Set(opts.onlyScopes) : undefined;
    const hasTeamGrant = !onlyScopes && grants.some((grant) => parseScopeId(grant.scopeId).kind === "team");
    const teamRows =
      hasTeamGrant && activeEntries.length
        ? ((await deps.teams?.forTurn(
            tenant,
            "",
            activeEntries.map(([, id]) => id),
          )) ?? [])
        : [];
    const teamsByKey = new Map<string, Set<string>>();
    for (const [key, id] of activeEntries) {
      const held = new Set<string>();
      for (const team of teamRows) {
        if ([...team.present].some((memberId) => samePerson(memberId, id))) held.add(team.id);
      }
      if (held.size) teamsByKey.set(key, held);
    }
    const sharedContext = isSharedScope(contextScope) ? contextScope : undefined;
    const externalSharedGrants = onlyScopes
      ? []
      : grants.filter((grant) => isSharedScope(grant.scopeId) && grant.scopeId !== sharedContext);
    for (const [key, id] of byKey) {
      const active = activeKeys.has(key);
      const personalAliases = active ? personIds(id) : [];
      const teams = teamsByKey.get(key);
      const perPersona = new Map<string, PersonaRole>();
      for (const grant of grants) {
        let applies = false;
        if (onlyScopes) {
          applies =
            onlyScopes.has(grant.scopeId) &&
            (isSharedScope(grant.scopeId) || (grant.scopeId === deps.orgScope && active));
        } else {
          const parsed = parseScopeId(grant.scopeId);
          if (parsed.kind === "personal")
            applies = active && personalAliases.some((alias) => samePerson(alias, parsed.ref ?? ""));
          else if (parsed.kind === "org") applies = active && grant.scopeId === deps.orgScope;
          else if (parsed.kind === "team") applies = active && Boolean(parsed.ref && teams?.has(parsed.ref));
          else if (parsed.kind === "channel" || parsed.kind === "group") applies = grant.scopeId === sharedContext;
        }
        if (!applies) continue;
        const prev = perPersona.get(grant.personaId);
        if (!prev || atLeast(grant.role, prev)) perPersona.set(grant.personaId, grant.role);
      }
      result.set(key, perPersona);
    }
    if (externalSharedGrants.length) {
      const pendingShared = [...byKey.entries()]
        .map(([key, id]) => {
          const perPersona = result.get(key)!;
          const scopes = [
            ...new Set(
              externalSharedGrants
                .filter((grant) => {
                  const prev = perPersona.get(grant.personaId);
                  return !prev || !atLeast(prev, grant.role);
                })
                .map((grant) => grant.scopeId),
            ),
          ];
          return [key, id, scopes] as const;
        })
        .filter(([, , scopes]) => scopes.length > 0);
      if (pendingShared.length) {
        const resolved = await Promise.all(
          pendingShared.map(async ([key, id, scopes]) => [key, new Set(await deps.memberOf(id, scopes))] as const),
        );
        for (const [key, held] of resolved) {
          const perPersona = result.get(key)!;
          for (const grant of externalSharedGrants) {
            if (!held.has(grant.scopeId)) continue;
            const prev = perPersona.get(grant.personaId);
            if (!prev || atLeast(grant.role, prev)) perPersona.set(grant.personaId, grant.role);
          }
        }
      }
    }
    for (const [key, id] of byKey) {
      const perPersona = result.get(key)!;
      const ownId = allowedOwnPersonaId(id, opts?.onlyScopes);
      if (ownId && uniquePersonas.includes(ownId) && !perPersona.has(ownId)) perPersona.set(ownId, "read");
    }
    return result;
  }

  return {
    get: (id) => store.get(id),
    role,
    rolesFor,
    roles: async (principalId) => {
      const grantees = await granteeScopes(principalId);
      const held = grantees.length ? await store.roles(grantees) : new Map<string, PersonaRole>();
      const ownId = allowedOwnPersonaId(principalId);
      if (ownId && !held.has(ownId) && (await store.get(ownId))) held.set(ownId, "read");
      return held;
    },
    async list(principalId, onlyScopes) {
      return { status: "ok", value: await listVisible(principalId, onlyScopes) };
    },
    async summaries(tenant, principalId, contextScope) {
      const grantees = await granteeScopes(principalId, contextScope, tenant);
      return grantees.length ? store.summariesFor(tenant, grantees) : [];
    },
    async canAsk(tenant, principalId, personaId, contextScope) {
      const grantees = await granteeScopes(principalId, contextScope, tenant, personaId, undefined, true);
      if (!grantees.length) return false;
      return (await store.summariesFor(tenant, grantees, { includeAsk: true, id: personaId })).length > 0;
    },
    async hasAskable(tenant, principalId, contextScope) {
      const grantees = await granteeScopes(principalId, contextScope, tenant, undefined, undefined, true);
      return grantees.length > 0 && store.hasAnyFor(tenant, grantees, { includeAsk: true });
    },
    async askableFor(tenant, principalId, contextScope) {
      const grantees = await granteeScopes(principalId, contextScope, tenant, undefined, undefined, true);
      return grantees.length ? store.summariesFor(tenant, grantees, { includeAsk: true }) : [];
    },
    async activeOwners(tenant, personaId) {
      const grants = (await store.access(personaId)).filter(
        (grant) => grant.role === "owner" && activeHolder(grant.scopeId, deps.isActive),
      );
      const personal: string[] = [];
      const teamIds: string[] = [];
      let hasOrg = false;
      for (const grant of grants) {
        const { kind, ref } = parseScopeId(grant.scopeId);
        if (kind === "personal" && ref) personal.push(ref);
        else if (kind === "team" && ref) teamIds.push(ref);
        else if (grant.scopeId === deps.orgScope) hasOrg = true;
      }
      const [teamMembers, orgPeople] = await Promise.all([
        teamIds.length && deps.teams ? deps.teams.memberPrincipalIds(tenant, teamIds) : [],
        hasOrg && deps.orgMembers ? deps.orgMembers() : [],
      ]);
      const seen = new Map<string, string>();
      for (const id of [...personal, ...teamMembers, ...orgPeople]) {
        if (!id || !deps.isActive(id)) continue;
        const key = foldPrincipalId(id);
        if (!seen.has(key)) seen.set(key, id);
      }
      return [...seen.values()];
    },
    detail(principalId, id, onlyScopes) {
      return guarded<PersonaDetail>(
        principalId,
        id,
        "read",
        async (persona, held) => {
          const [access, credentials] = await Promise.all([store.access(id), credentialsOf(id)]);
          return { status: "ok", value: { ...persona, role: held, access, credentials } };
        },
        onlyScopes,
      );
    },
    validateAccess: (access) => validateAccessEntries(access, deps.isActive),
    validateCreate,
    async create(principalId, input) {
      const checked = await validateCreate(principalId, input);
      if (checked.status !== "ok") return checked;
      const { fields: named, access } = checked.value;
      let persona: Persona;
      try {
        persona = await store.create(
          named.icon ? named : { ...named, icon: await pickIcon(named) },
          access,
          principalId,
        );
      } catch (e) {
        if (e instanceof PersonaOwnerRequired || e instanceof PersonaChannelPinned)
          return { status: "invalid", message: e.message };
        throw e;
      }
      return { status: "ok", value: { ...persona, role: "owner" } };
    },
    async suggest(principalId, brief, onlyScopes) {
      if (typeof brief !== "string" || !brief.trim()) return { status: "invalid", message: "brief required" };
      if (brief.length > MAX_BRIEF_CHARS)
        return { status: "invalid", message: `brief must be at most ${MAX_BRIEF_CHARS} characters` };
      const [bots, branding] = await Promise.all([
        listVisible(principalId, onlyScopes),
        resolveBranding(deps.config, deps.orgScope),
      ]);
      return {
        status: "ok",
        value: await suggestPersona(deps.suggestModel, brief.trim(), {
          ...(branding.orgName ? { orgName: branding.orgName } : {}),
          ...(branding.selfLabel ? { assistantName: branding.selfLabel } : {}),
          botNames: bots.map((bot) => bot.name),
        }),
      };
    },
    async route(tenant, principalId, draft) {
      if (typeof draft !== "string" || !draft.trim()) return { status: "invalid", message: "draft required" };
      const grantees = await granteeScopes(principalId, undefined, tenant);
      const bots = grantees.length ? await store.summariesFor(tenant, grantees) : [];
      return { status: "ok", value: { personaId: await routePersona(deps.routeModel, draft, bots) } };
    },
    async fillMissingIcons(tenant) {
      let filled = 0;
      for (const persona of await store.neverIconed(tenant))
        if (await store.fillIcon(tenant, persona.id, await pickIcon(persona))) filled++;
      return filled;
    },
    update(principalId, id, input) {
      return guarded<PersonaView>(principalId, id, "write", async (_persona, held) => {
        const fields = fieldsFrom(input, false);
        if (typeof fields === "string") return { status: "invalid", message: fields };
        const updated = await store.update(id, fields, principalId);
        return updated ? { status: "ok", value: { ...updated, role: held } } : { status: "not_found" };
      });
    },
    versions(principalId, id, page, onlyScopes) {
      return guarded<PersonaVersionPage>(
        principalId,
        id,
        "read",
        async () => ({
          status: "ok",
          value: await store.versions(id, page),
        }),
        onlyScopes,
      );
    },
    restore(principalId, id, version) {
      return guarded<PersonaView>(principalId, id, "write", async (_persona, held) => {
        const snapshot = await store.version(id, version);
        if (!snapshot) return { status: "not_found" };
        const { name, description, instructions, icon } = snapshot;
        const restored = await store.update(
          id,
          { name, description, instructions, icon: icon ?? null },
          principalId,
          version,
        );
        return restored ? { status: "ok", value: { ...restored, role: held } } : { status: "not_found" };
      });
    },
    remove(principalId, id, onRevoked) {
      return guarded<true>(principalId, id, "owner", async () => {
        await revoke(await credentialsOf(id), onRevoked);
        return (await store.remove(id)) ? { status: "ok", value: true } : { status: "not_found" };
      });
    },
    setAccess(principalId, id, access) {
      return guarded<PersonaAccess[]>(principalId, id, "owner", async () => {
        const checked = validateAccessEntries(access, deps.isActive);
        if (!checked.ok) return { status: "invalid", message: checked.message };
        try {
          await store.replaceAccess(id, checked.entries, principalId);
        } catch (e) {
          if (e instanceof PersonaOwnerRequired || e instanceof PersonaChannelPinned)
            return { status: "invalid", message: e.message };
          throw e;
        }
        return { status: "ok", value: await store.access(id) };
      });
    },
    attachCredential(principalId, id, credentialId) {
      return guarded<{ grantId: string }>(principalId, id, "owner", async (persona) => {
        if (!deps.keychain) return { status: "invalid", message: "keychain unavailable" };
        if (typeof credentialId !== "string" || !credentialId)
          return { status: "invalid", message: "credentialId required" };
        const grant = await deps.keychain.createGrant({
          credentialId,
          ownerId: principalId,
          audienceScopeId: personaScope(id),
          mode: "standing",
          purpose: `attached to persona "${persona.name}" by its owner`,
        });
        return { status: "ok", value: { grantId: grant.id } };
      });
    },
    detachCredential(principalId, id, grantId, onRevoked) {
      return guarded<true>(principalId, id, "owner", async () => {
        const credential = (await credentialsOf(id)).find((c) => c.grantId === grantId);
        if (!credential) return { status: "not_found" };
        await revoke([credential], onRevoked);
        return { status: "ok", value: true };
      });
    },
    async assign(principalId, session, personaId, onlyScopes) {
      if (personaId === null) {
        await deps.sessions.setPersona(session.id, null);
        return { status: "ok", value: null };
      }
      const persona = await store.get(personaId);
      const held = persona ? await role(principalId, personaId, session.scopeId, onlyScopes) : null;
      if (!persona || !held) return { status: "not_found" };
      const { runtime } = await adopt(session, personaId);
      return {
        status: "ok",
        value: { ...persona, role: held, ...(runtime ? { sessionModelId: runtime.modelId } : {}) },
      };
    },
    startOnDefaultModel,
    adopt,
    pinnedIn: (scopes) => store.pinnedIn(scopes),
    async forTurn(personaId, actorId, contextScope) {
      const own = personaId !== undefined && actsAsScope(actorId, personaScope(personaId));
      const pinnedHere = isSharedScope(contextScope)
        ? (await store.pinnedIn([contextScope])).get(contextScope)
        : undefined;
      personaId ??= pinnedHere;
      const pinned = personaId !== undefined && personaId === pinnedHere;
      if (!personaId) return PERSONAS_HINT;
      const persona = await store.get(personaId);
      if (!persona) return "This conversation's persona was deleted, so this turn runs without one.";
      if (!own && !(await role(actorId, personaId, contextScope)))
        return `This conversation uses the persona "${persona.name}", but the person who sent this message has no access to it, so this turn runs without it.`;
      const app = (await deps.hasApp?.(personaId)) ? personaSlackAccount(personaId) : undefined;
      return { persona, scope: personaScope(personaId), ...(app ? { app } : {}), ...(pinned ? { pinned: true } : {}) };
    },
  };
}

export async function personaWornBy(
  deps: { personas?: Pick<PersonaService, "forTurn">; errors?: Pick<ErrorLog, "record"> },
  personaId: string | undefined,
  actorId: string,
  contextScope: ScopeId,
  what: string,
): Promise<WornPersona | undefined> {
  const held = personaId ? await deps.personas?.forTurn(personaId, actorId, contextScope) : null;
  if (typeof held === "string")
    recordErrorInBinding(deps.errors, {
      category: "persona",
      code: "persona_unavailable",
      message: `${what} goes out without its persona ${personaId}: ${held}`,
      scopeLabel: contextScope,
    });
  return held && typeof held === "object" ? wornPersona(held.persona, held.app) : undefined;
}

export function personaPrompt({ persona, scope, pinned }: PersonaForTurn, sharesNotebook: boolean): string {
  const lines = [
    `## Persona: ${persona.name}`,
    `You are ${persona.name} (${scope}). Your skills, notes and credential grants come from that scope, along with whatever else you hold there (files, apps, computers, crons, webhooks, loops). To say what you hold, call GET /v1/personas/${persona.id}: it works in any conversation, while admin reads can be refused outside a DM, and "Crons scheduled here" lists this conversation's, not yours. Who is in the room and where your writes land still come from this conversation. Organization instructions still bind you, but your name, and your voice where your instructions below set one, replace any they give the assistant.`,
    `You never own a credential: each one you use belongs to a person or the organization and is only granted to you. Personas in /v1/apis says how to give you anything else.`,
  ];
  if (pinned)
    lines.push(
      `This channel or group pinned ${persona.name}. An owner can unpin it on the persona page; one conversation can pick another persona.`,
    );
  if (sharesNotebook)
    lines.push(
      `Memory is the exception to where writes land: what you save here goes to ${persona.name}'s notebook, which every conversation using ${persona.name} reads.`,
    );
  if (persona.description.trim()) lines.push(`Purpose: ${persona.description.trim()}`);
  if (persona.instructions.trim()) lines.push("", persona.instructions.trim());
  return lines.join("\n");
}

export function threadPersona(
  stored: Pick<Session, "personaId" | "surfaceBinding"> | null | undefined,
  arrivedOn: Session["surfaceBinding"],
): { kept: string | undefined; adopts: boolean } {
  const began = stored?.surfaceBinding?.author.account;
  const persona = stored?.personaId ?? undefined;
  const elsewhere = Boolean(began && arrivedOn && began !== arrivedOn.author.account);
  const kept = elsewhere && persona && began === personaSlackAccount(persona) ? undefined : persona;
  return { kept, adopts: !kept && !elsewhere };
}

export async function routedPersonaTurn(
  personas: Pick<PersonaService, "forTurn">,
  routed: { persona?: string; ruleId: string } | undefined,
  personaId: string | undefined,
  current: PersonaForTurn | string | null,
  actorId: string,
  contextScope: ScopeId,
): Promise<{ turn: PersonaForTurn | string | null; note?: string }> {
  const currentId = current && typeof current === "object" ? current.persona.id : personaId;
  if (!routed?.persona || routed.persona === currentId) return { turn: current };
  if (current && typeof current === "object" && (current.pinned || actsAsScope(actorId, current.scope)))
    return {
      turn: current,
      note: `The decision rule ${routed.ruleId} picked the persona ${routed.persona} for this message, but this conversation already wears ${current.persona.name}${current.pinned ? ", pinned here," : ""} which takes precedence. PUT /v1/sessions/:id/persona switches to another persona.`,
    };
  const picked = await personas.forTurn(routed.persona, actorId, contextScope);
  if (picked && typeof picked === "object")
    return {
      turn: { ...picked, routedBy: routed.ruleId },
      note: `The decision rule ${routed.ruleId} routed this conversation to the persona ${picked.persona.name} from this message, and the conversation keeps it. PUT /v1/sessions/:id/persona switches to another persona, or null drops it.`,
    };
  return {
    turn: current,
    note: `The decision rule ${routed.ruleId} picked the persona ${routed.persona} for this message, but the sender can't use it here, so the conversation's persona is unchanged. A persona owner can share it with them, or an org admin can change ${routed.ruleId} in Settings → Decision rules.`,
  };
}
