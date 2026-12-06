import type { ScopedConfigStore } from "../resolution/config-store.ts";
import { personIds } from "../directory/person.ts";
import { validProjectIcon } from "../projects/project-store.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { onTeam, type TeamStore } from "../teams/teams.ts";
import type { Keychain } from "../credentials/keychain.ts";
import { projectIdFromGroupRef } from "../projects/project-store.ts";
import { actsAsScope, isSharedScope, parseScopeId, personaSlackAccount, scopeId, wornPersona } from "../types.ts";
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

interface PersonaView extends Persona {
  role: PersonaRole;
}

interface PersonaDetail extends PersonaView {
  homeScopeId: ScopeId;
  access: Array<PersonaAccess & { personasEnabled: boolean }>;
  credentials: Array<{ grantId: string; service: string; ownerId: string }>;
}

export type PersonaResult<T> =
  | { status: "ok"; value: T }
  | { status: "not_found" | "forbidden" | "disabled" }
  | { status: "invalid"; message: string };

export interface PersonaForTurn {
  persona: Persona;
  scope: ScopeId;
  app?: string;
  pinned?: boolean;
  routedBy?: string;
}

export interface PersonaService {
  enabledFor(principalId: string): Promise<boolean>;
  roles(principalId: string): Promise<Map<string, PersonaRole>>;
  role(principalId: string, personaId: string, contextScope?: ScopeId): Promise<PersonaRole | null>;
  get(id: string): Promise<Persona | null>;
  access(id: string): Promise<PersonaAccess[]>;
  hold(
    principalId: string,
    id: string,
  ): Promise<{ role: PersonaRole; homeScopeId: ScopeId; projectScopeIds: ScopeId[] } | null>;
  held(principalIds: readonly string[], ids: readonly string[]): Promise<Array<Set<string>>>;
  list(principalId: string): Promise<PersonaResult<PersonaView[]>>;
  summaries(tenant: Tenant, principalId: string, contextScope?: ScopeId): Promise<PersonaSummary[]>;
  detail(principalId: string, id: string): Promise<PersonaResult<PersonaDetail>>;
  create(principalId: string, input: unknown): Promise<PersonaResult<PersonaView>>;
  suggest(principalId: string, brief: unknown): Promise<PersonaResult<PersonaSuggestion>>;
  route(tenant: Tenant, principalId: string, draft: unknown): Promise<PersonaResult<{ personaId: string | null }>>;
  fillMissingIcons(tenant: Tenant): Promise<number>;
  update(principalId: string, id: string, input: unknown): Promise<PersonaResult<PersonaView>>;
  remove(principalId: string, id: string, onRevoked: (grantId: string) => void): Promise<PersonaResult<true>>;
  versions(
    principalId: string,
    id: string,
    page: { before?: number; limit: number; full?: boolean },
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
    session: Pick<Session, "id" | "scopeId" | "runtime" | "botRootId">,
    personaId: string | null,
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

export const BOT_CHAT_KEEPS_ITS_BOT = "This chat stays with its Bot. Start a new chat to use a different Bot.";
export const BOT_ROOM_CLOSED = "This Bot is no longer shared with you, so this message was not run.";

const PERSONAS_HINT =
  "A persona changes your name, icon and instructions. Anyone can give one conversation a persona; an owner can pin one in a channel or group so every conversation there wears it (personas in /v1/apis). Skills list and search include the skills of personas the sender can use, with or without wearing one.";

const GRANTEE_KINDS = new Set(["personal", "team", "org", "channel", "group"]);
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
    if (!validProjectIcon(body.icon))
      return 'icon must be {kind:"emoji",value:<one emoji>}, {kind:"custom",name:<custom emoji name>}, {kind:"image",url:<https image URL>}, or null';
    fields.icon = body.icon;
  }
  return fields;
}

export function createPersonaService(deps: {
  store: PersonaStore;
  flags: Pick<FeatureFlagStore, "enabled">;
  orgScope: ScopeId;
  teams?: Pick<TeamStore, "forTurn">;
  sessions: Pick<SessionStore, "setPersona" | "setRuntime">;
  isActive: (principalId: string) => boolean;
  memberOf: (principalIds: readonly string[], scopes: readonly ScopeId[]) => Promise<ScopeId[][]>;
  keychain?: Pick<Keychain, "grantsForScope" | "createGrant" | "revokeGrant">;
  config?: Pick<ScopedConfigStore, "getRuntimeSelectionDurable" | "getBrandingDurable">;
  suggestModel?: SuggestModel;
  routeModel?: SuggestModel;
  hasApp?: (personaId: string) => Promise<boolean>;
}): PersonaService {
  const { store } = deps;
  const enabledFor = (principalId: string) => deps.flags.enabled("personas", scopeId("personal", principalId));
  const pickIcon = async (fields: Pick<Persona, "name" | "description" | "instructions">) =>
    (await suggestPersona(deps.suggestModel, [fields.name, fields.description, fields.instructions].join("\n").trim()))
      .icon;

  async function granteesOf(
    principalIds: readonly string[],
    contextScope?: ScopeId,
    tenant = ambientTenant(),
    ids?: readonly string[],
  ) {
    const [teams, shared] = await Promise.all([
      deps.teams?.forTurn(tenant, "", principalIds) ?? [],
      store.sharedGrantees(tenant, ids),
    ]);
    const memberships = await deps.memberOf(principalIds, shared);
    const scopes = principalIds.map((principalId, i) => [
      ...personIds(principalId).map((person) => scopeId("personal", person)),
      deps.orgScope,
      ...teams.filter((team) => onTeam(team, principalId)).map((team) => scopeId("team", team.id)),
      ...memberships[i]!,
      ...(isSharedScope(contextScope) ? [contextScope!] : []),
    ]);
    return { tenant, scopes };
  }

  const granteeScopes = async (principalId: string, contextScope?: ScopeId, tenant?: Tenant, id?: string) =>
    (await granteesOf([principalId], contextScope, tenant, id ? [id] : undefined)).scopes[0]!;

  async function hold(principalId: string, personaId: string, contextScope?: ScopeId) {
    const grantees = await granteeScopes(principalId, contextScope, undefined, personaId);
    const held = (await store.roles(grantees, personaId)).get(personaId);
    if (!held) return null;
    const projectScopeIds = grantees
      .filter((grantee) => {
        const { kind, ref } = parseScopeId(grantee);
        return kind === "group" && projectIdFromGroupRef(ref) !== null;
      })
      .sort();
    return { role: held, homeScopeId: projectScopeIds[0] ?? scopeId("personal", principalId), projectScopeIds };
  }

  const role = async (principalId: string, personaId: string, contextScope?: ScopeId) =>
    (await hold(principalId, personaId, contextScope))?.role ?? null;

  async function held(principalIds: readonly string[], personaIds: readonly string[]) {
    const { tenant, scopes } = await granteesOf(principalIds, undefined, undefined, personaIds);
    const grants = await store.holders(tenant, scopes.flat(), personaIds);
    return scopes.map(
      (own) => new Set(grants.filter((grant) => own.includes(grant.scopeId)).map((grant) => grant.personaId)),
    );
  }

  async function guarded<T>(
    principalId: string,
    id: string,
    floor: PersonaRole,
    fn: (persona: Persona, role: PersonaRole, homeScopeId: ScopeId) => Promise<PersonaResult<T>>,
  ): Promise<PersonaResult<T>> {
    if (!(await enabledFor(principalId))) return { status: "disabled" };
    const persona = await store.get(id);
    const mine = persona ? await hold(principalId, id) : null;
    if (!persona || !mine) return { status: "not_found" };
    if (!atLeast(mine.role, floor)) return { status: "forbidden" };
    return fn(persona, mine.role, mine.homeScopeId);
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
    return (await deps.sessions.setPersona(session.id, personaId)) ? startOnDefaultModel(session, personaId) : session;
  }

  return {
    get: (id) => store.get(id),
    access: (id) => store.access(id),
    hold,
    held,
    enabledFor,
    role,
    roles: async (principalId) => store.roles(await granteeScopes(principalId)),
    async list(principalId) {
      if (!(await enabledFor(principalId))) return { status: "disabled" };
      return { status: "ok", value: await store.listFor(await granteeScopes(principalId)) };
    },
    async summaries(tenant, principalId, contextScope) {
      if (!(await enabledFor(principalId))) return [];
      return store.summariesFor(tenant, await granteeScopes(principalId, contextScope, tenant));
    },
    detail(principalId, id) {
      return guarded<PersonaDetail>(principalId, id, "read", async (persona, held, homeScopeId) => {
        const orgEnabled = await deps.flags.enabled("personas", deps.orgScope);
        const access = await Promise.all(
          (await store.access(id)).map(async (grant) => {
            const { kind, ref } = parseScopeId(grant.scopeId);
            return { ...grant, personasEnabled: kind === "personal" ? await enabledFor(ref) : orgEnabled };
          }),
        );
        return {
          status: "ok",
          value: {
            ...persona,
            role: held,
            access,
            credentials: await credentialsOf(id),
            homeScopeId,
          },
        };
      });
    },
    async create(principalId, input) {
      if (!(await enabledFor(principalId))) return { status: "disabled" };
      const fields = fieldsFrom(input, true);
      if (typeof fields === "string") return { status: "invalid", message: fields };
      const named = { description: "", instructions: "", ...fields, name: fields.name! };
      const persona = await store.create(
        named.icon ? named : { ...named, icon: await pickIcon(named) },
        scopeId("personal", principalId),
        principalId,
      );
      return { status: "ok", value: { ...persona, role: "owner" } };
    },
    async suggest(principalId, brief) {
      if (!(await enabledFor(principalId))) return { status: "disabled" };
      if (typeof brief !== "string" || !brief.trim()) return { status: "invalid", message: "brief required" };
      if (brief.length > MAX_BRIEF_CHARS)
        return { status: "invalid", message: `brief must be at most ${MAX_BRIEF_CHARS} characters` };
      const [bots, branding] = await Promise.all([
        store.listFor(await granteeScopes(principalId)),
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
      if (!(await enabledFor(principalId))) return { status: "disabled" };
      if (typeof draft !== "string" || !draft.trim()) return { status: "invalid", message: "draft required" };
      const bots = await store.summariesFor(tenant, await granteeScopes(principalId, undefined, tenant));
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
    versions(principalId, id, page) {
      return guarded<PersonaVersionPage>(principalId, id, "read", async () => ({
        status: "ok",
        value: await store.versions(id, page),
      }));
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
        if (!Array.isArray(access)) return { status: "invalid", message: "access must be an array" };
        const entries: PersonaAccessEntry[] = [];
        for (const entry of access as unknown[]) {
          const e = (entry ?? {}) as Record<string, unknown>;
          const target = typeof e.scopeId === "string" ? e.scopeId.trim() : "";
          const kind = parseScopeId(target).kind;
          if (!kind || !GRANTEE_KINDS.has(kind) || !parseScopeId(target).ref)
            return {
              status: "invalid",
              message: `scopeId must be personal:, team:, org:, channel: or group: (got ${target})`,
            };
          if (!PERSONA_ROLES.includes(e.role as PersonaRole))
            return { status: "invalid", message: "role must be owner, write or read" };
          if (isSharedScope(target) && e.role !== "read")
            return { status: "invalid", message: "a channel or group can only be given read access" };
          if (e.pinned !== undefined && typeof e.pinned !== "boolean")
            return { status: "invalid", message: "pinned must be a boolean" };
          if (e.pinned && !isSharedScope(target))
            return { status: "invalid", message: "only a channel or group can be pinned" };
          entries.push({ scopeId: target, role: e.role as PersonaRole, ...(e.pinned ? { pinned: true } : {}) });
        }
        if (new Set(entries.map((entry) => entry.scopeId)).size !== entries.length)
          return { status: "invalid", message: "each scope may appear once" };
        const staysOwner = ({ scopeId: holder, role }: { scopeId: ScopeId; role: PersonaRole }) =>
          role === "owner" && activeHolder(holder, deps.isActive);
        if (entries.some((entry) => entry.role === "owner") && !entries.some(staysOwner))
          return { status: "invalid", message: "a persona needs at least one active owner" };
        try {
          await store.replaceAccess(id, entries, principalId);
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
    async assign(principalId, session, personaId) {
      if (!(await enabledFor(principalId))) return { status: "disabled" };
      if (session.botRootId) return { status: "invalid", message: BOT_CHAT_KEEPS_ITS_BOT };
      if (personaId === null) {
        await deps.sessions.setPersona(session.id, null);
        return { status: "ok", value: null };
      }
      const persona = await store.get(personaId);
      const held = persona ? await role(principalId, personaId, session.scopeId) : null;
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
      if (!own && !(await enabledFor(actorId)))
        return personaId ? "Personas are turned off for this person, so this turn runs without one." : null;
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
    `You are ${persona.name} (${scope}). Your skills, notes and credential grants come from that scope, along with whatever else you hold there (files, apps, computers, crons, webhooks, loops); GET /v1/personas/${persona.id} lists them, while "Crons scheduled here" lists this conversation's, not yours. Who is in the room and where your writes land still come from this conversation. Organization instructions still bind you, but your name, and your voice where your instructions below set one, replace any they give the assistant.`,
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
  keepsBot = false,
): Promise<{ turn: PersonaForTurn | string | null; note?: string }> {
  const currentId = current && typeof current === "object" ? current.persona.id : personaId;
  if (keepsBot || !routed?.persona || routed.persona === currentId) return { turn: current };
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
