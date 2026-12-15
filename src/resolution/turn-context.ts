import { memoryRecallLabels } from "../memory/recall-labels.ts";
import { readRoomItems, type RecallRooms } from "../memory/room-recall.ts";
import { memoryRecallQuery, RECALL_LIMIT } from "../memory/semantic-recall.ts";
import { samePerson } from "../directory/person.ts";
import type { SurfaceCache } from "../surface-cache/types.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import {
  boundSourceEvidence,
  disclosedMemory,
  withBoundSourceEvidence,
  type MemoryDisclosure,
} from "../memory/disclosure.ts";
import {
  notebookSearchLimit,
  readNotebook,
  recallAcrossScopes,
  recallLabel,
  searchNotebooks,
} from "../memory/cross-scope.ts";
import { deliveredCards, shownFacts } from "../memory/recall-delta.ts";
import { brainCards } from "../memory/brain-card.ts";
import type { Item } from "../sessions/items.ts";
import { RECALL_MAX_CHARS } from "../memory/notebook.ts";
import { reachableFileGrants, type AclStore } from "../acl/acl-store.ts";
import { parseRef } from "../acl/resource-ref.ts";
import { entitledScopes, loadsScopeContext } from "./context-filter.ts";
import { swallowAs } from "../util/errors.ts";
import { tracePhase } from "../../plugins/chassis/src/error-reporting.ts";
import { readContextFile } from "./context-files.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import {
  brainActsAsPerson,
  changesNotebookOnly,
  turnAuthority,
  type BoundBrain,
  type MemoryRecallContext,
  type MemoryService,
} from "../memory/memory-service.ts";
import { connectorTool, uniqueTools, type McpToolDescriptor } from "../mcp/mcp-tool-service.ts";
import type { MemoryFact } from "../memory/facts.ts";
import { recallMemoryScopes, type MemoryPolicy } from "../memory/policy.ts";
import type { SkillStore, GrantedSkillRef } from "../skills/skill-store.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import {
  isRecallRoom,
  isSharedScope,
  parseScopeId,
  personalScope,
  scopeId,
  type GrantedHandle,
  type Resolution,
  type ScopeId,
  type Principal,
} from "../types.ts";
import { carriedFileHandles, sharingSourcesForTurn } from "./sharing-access.ts";

import {
  createMembershipControlsScope,
  type CurrentScopeMembers,
  type CurrentSharedScopes,
} from "./scope-membership.ts";
import type { Tenant } from "../tenants/context.ts";
import type { TeamStore } from "../teams/teams.ts";

type ContextInput = Omit<Parameters<typeof sharingSourcesForTurn>[0], "posture"> & {
  tenant: Tenant;
  resolution: Resolution;
  audienceScopeId?: ScopeId;
  external?: boolean;
  audience: Principal[];
  publishMembers?: Principal[];
  teams?: TeamStore;
  sessionParticipantIds?: readonly string[];
  acl: Pick<AclStore, "sharedOfKindForAudience" | "find">;
  memoryPolicy: MemoryPolicy;
  useMemory: boolean;
  ownScopeBotWork: boolean;
  notebookOnly?: boolean;
  personas?: Pick<PersonaService, "summaries" | "forTurn">;
  personaConsultation?: () => Promise<{ tenant: Tenant; via: readonly string[]; scopes: readonly ScopeId[] }>;
  sharedNotebook?: ScopeId;
  memory: MemoryService;
  files: FileArtifactStore;
  skills?: SkillStore;
  auditLog?: AuditLog;
  currentScopeMembers?: CurrentScopeMembers;
  currentSharedScopes?: CurrentSharedScopes;
  directory?: DirectoryStore;
  surfaceCache?: Pick<SurfaceCache, "recallRoomMessages">;
};

const BRAIN_ABOUT =
  "The person's brains here are read as them: check them before saying you don't know someone or something.";
const ROOM_BRAIN_ABOUT =
  "Read as this room, never as one person: check them before saying you don't know someone or something.";

export function withBrainTools(
  connectors: McpToolDescriptor[] | undefined,
  brains: readonly Pick<BoundBrain, "id" | "label" | "tools" | "scope" | "sourceId" | "endpoint">[],
): McpToolDescriptor[] | undefined {
  const listed = brains.filter((brain) => brain.tools.length > 0);
  if (!listed.length) return connectors;
  return uniqueTools([
    ...(connectors ?? []),
    ...listed.flatMap(({ id, label, tools, scope, sourceId, endpoint }, index) =>
      tools.map((tool) => ({
        ...connectorTool(
          { id: sourceId ? `brain.${id}.${sourceId}` : `brain.${id}`, name: recallLabel(label), readOnly: true },
          index === 0 ? { about: sourceId ? ROOM_BRAIN_ABOUT : BRAIN_ABOUT } : {},
          tool,
        ),
        brain: id,
        ...(sourceId ? { shared: { scope, sourceId, endpoint } } : {}),
      })),
    ),
  ]);
}

export async function resolveTurnContext(input: ContextInput) {
  const { resolution, memoryPolicy, useMemory } = input;
  const sharingSources = input.external
    ? []
    : await sharingSourcesForTurn({ ...input, posture: resolution.sharingPosture });
  const memoryScopeId = resolution.writableScopeId;
  const notebookScopeId = input.sharedNotebook ?? memoryScopeId;
  const read = useMemory ? recallMemoryScopes(memoryPolicy, notebookScopeId, resolution.readOnlyScopeIds) : [];
  const memoryAccess =
    (useMemory && memoryPolicy.capture !== "off") || read.length
      ? {
          ...(useMemory && memoryPolicy.capture !== "off" ? { write: notebookScopeId } : {}),
          read,
          ...(input.notebookOnly ? { notebookOnly: true as const } : {}),
        }
      : undefined;
  const ownDm =
    brainActsAsPerson(
      turnAuthority(input.actor.id, memoryAccess, input.personAuthority),
      input.targetScope,
      input.audienceScopeId,
    ) &&
    useMemory &&
    !input.ownScopeBotWork &&
    !input.external &&
    memoryPolicy.recall === "visible" &&
    input.actor.type === "internal" &&
    input.audience.length > 0 &&
    input.audience.every((person) => person.type === "internal" && samePerson(person.id, input.actor.id)) &&
    (input.sessionParticipantIds ?? []).every((id) => samePerson(id, input.actor.id));
  let roomSessionId: string | undefined;
  const freshRooms = async (): Promise<RecallRooms> =>
    ownDm && input.directory?.memberRecallRooms
      ? await input.directory.memberRecallRooms(
          input.tenant,
          input.actor.id,
          roomSessionId,
          undefined,
          await input.personas
            ?.summaries(input.tenant, input.actor.id, input.targetScope)
            .catch(swallowAs("DM recall: readable Bots", [])),
        )
      : new Map();
  let snapshotRooms: Promise<RecallRooms> | undefined;
  const turnRooms = () => (snapshotRooms ??= freshRooms().catch(swallowAs("DM room membership", new Map())));
  const shownRoomSources = new Set<ScopeId>();
  const remember = (scope: ScopeId, sources: readonly ScopeId[] = []) => {
    if (!ownDm) return;
    for (const source of [scope, ...sources]) if (isRecallRoom(source)) shownRoomSources.add(source);
  };
  const recordRead = (scope: ScopeId, resource: string) => {
    input.auditLog?.record(input.tenant, {
      at: Date.now(),
      principalId: input.actor.id,
      action: "sharing.cross_context_read",
      resource,
      scopeLabel: input.targetScope,
      detail: JSON.stringify({ actor: input.actor.id, source: scope, target: input.targetScope }),
    });
  };
  const disclosure: MemoryDisclosure = {
    actor: input.actor,
    targetScope: input.targetScope,
    nativeScopes: read,
    audience: input.audience,
    open: resolution.sharingPosture === "open" && input.personAuthority,
    sharedRead:
      input.personAuthority && !input.external && input.publishMembers
        ? {
            members: input.publishMembers,
            membershipControlsScope: createMembershipControlsScope({ directory: input.directory }),
            teams: (ids) => input.teams?.forTurn(input.tenant, input.targetScope, ids),
          }
        : undefined,
    ...(input.notebookOnly ? { notebookOnly: true } : {}),
    config: input.config,
    isCurrentSharedScopeMember: input.isCurrentSharedScopeMember,
    currentScopeMembers: input.currentScopeMembers,
    ...(parseScopeId(input.targetScope).kind === "personal" ? { memberRooms: freshRooms } : {}),
  };
  const memory = disclosedMemory(input.memory, disclosure);
  const forRooms = (rooms: () => Promise<RecallRooms>) =>
    disclosure.memberRooms ? disclosedMemory(input.memory, { ...disclosure, memberRooms: rooms }) : memory;
  const turnMemory = forRooms(turnRooms);
  const held = new Map<ScopeId, Map<string, MemoryFact>>();
  const heldMessages = new Map<ScopeId, Map<string, string>>();
  const reader = {
    actorId: input.actor.id,
    ...(input.audienceScopeId ? { audienceScopeId: input.audienceScopeId } : {}),
  };
  const brainAuthority = (personAuthority: boolean) => {
    const by = turnAuthority(input.actor.id, memoryAccess, personAuthority);
    if (read.includes(memoryScopeId) && brainActsAsPerson(by, memoryScopeId, input.audienceScopeId))
      return { by, scopes: [memoryScopeId] };
    return by.personAuthority && !changesNotebookOnly(by) && disclosure.sharedRead && isSharedScope(input.targetScope)
      ? { by, scopes: read }
      : undefined;
  };
  const turnStartEvidence = boundSourceEvidence();
  const atTurnStart = <T>(read: () => Promise<T>) => withBoundSourceEvidence(read, turnStartEvidence);
  const listBrains = (scopes: readonly ScopeId[]) =>
    atTurnStart(async () => (await memory.brains?.(scopes, reader).catch(swallowAs("turn context: brains", []))) ?? []);
  let listedBrains: Promise<BoundBrain[]> | undefined;
  const boundBrains = (scopes: readonly ScopeId[]) => (listedBrains ??= listBrains(scopes));
  let heldPersonas: Promise<ScopeId[]> | undefined;
  const personaSkillScopes = () =>
    (heldPersonas ??=
      !input.personAuthority || input.notebookOnly || !input.personas
        ? Promise.resolve([])
        : input.personas
            .summaries(input.tenant, input.actor.id, input.targetScope)
            .then((held) => held.map((persona) => scopeId("persona", persona.id))));
  const [openHandles, personaHandles] = await Promise.all([
    carriedFileHandles(sharingSources, input.files, "open_posture"),
    resolution.personaScopeId
      ? carriedFileHandles([resolution.personaScopeId], input.files, "persona")
      : Promise.resolve([]),
  ]);
  const handles = [...resolution.grantedHandles, ...openHandles, ...personaHandles];
  const targetKind = parseScopeId(input.targetScope).kind;
  const openRoomScope = (handle: GrantedHandle): ScopeId | null => {
    const owner = parseScopeId(handle.ownerScopeId);
    if ((owner.kind === "channel" || owner.kind === "group") && targetKind === "personal") return handle.ownerScopeId;
    if (
      owner.kind === "personal" &&
      samePerson(owner.ref, input.actor.id) &&
      (targetKind === "channel" || targetKind === "group")
    )
      return input.targetScope;
    return null;
  };
  const filterReadable = async (candidates: readonly GrantedHandle[]): Promise<GrantedHandle[]> => {
    if (input.external || candidates.length === 0) return [];
    const aclItems = candidates.filter((h) => h.source === "acl_grant");
    const openRooms = [
      ...new Set(
        candidates
          .filter((h) => h.source === "open_posture")
          .map(openRoomScope)
          .filter((scope): scope is ScopeId => scope !== null),
      ),
    ];
    const personaScopes = [...new Set(candidates.filter((h) => h.source === "persona").map((h) => h.ownerScopeId))];
    const [liveFiles, liveAcl, liveOpen, livePersonas] = await Promise.all([
      input.files
        .resolveByIds(candidates.map((h) => ({ id: h.fileId, ownerScopeId: h.ownerScopeId })))
        .then((rows) => new Set(rows.map((f) => `${f.ownerScopeId}\0${f.id}`))),
      aclItems.length
        ? reachableFileGrants(
            input.acl,
            input.tenant,
            aclItems.map((h) => ({ ownerScopeId: h.ownerScopeId, ref: h.fileId })),
            input.audience,
            input.targetScope,
            resolution.orgScopeId,
            entitledScopes(input.ownScopeBotWork),
          )
        : new Set<string>(),
      openRooms.length &&
      input.personAuthority &&
      input.actor.type === "internal" &&
      input.config &&
      input.isCurrentSharedScopeMember
        ? Promise.all([
            input.config.resolveSharingPosturesDurable(personalScope(input.actor.id), openRooms),
            input.currentSharedScopes
              ? input.currentSharedScopes(input.actor.id, openRooms)
              : Promise.all(
                  openRooms.map(async (s) => ((await input.isCurrentSharedScopeMember!(input.actor.id, s)) ? s : null)),
                ).then((r) => r.filter((s): s is ScopeId => s !== null)),
          ]).then(([postures, members]) => {
            const memberSet = new Set(members);
            return new Set(openRooms.filter((s) => postures.get(s) === "open" && memberSet.has(s)));
          })
        : new Set<ScopeId>(),
      personaScopes.length && input.personas
        ? (async () => {
            const consultation = input.personaConsultation ? await input.personaConsultation() : undefined;
            const kept = await Promise.all(
              personaScopes.map(async (scope) => {
                const { kind, ref } = parseScopeId(scope);
                const worn =
                  kind === "persona" && ref
                    ? await input.personas!.forTurn(ref, input.actor.id, input.targetScope, consultation)
                    : null;
                return worn && typeof worn === "object" ? scope : null;
              }),
            );
            return new Set(kept.filter((s): s is ScopeId => s !== null));
          })()
        : new Set<ScopeId>(),
    ]);
    return candidates.filter((handle) => {
      const key = `${handle.ownerScopeId}\0${handle.fileId}`;
      if (!liveFiles.has(key)) return false;
      if (handle.source === "acl_grant") return liveAcl.has(key);
      if (handle.source === "persona") return livePersonas.has(handle.ownerScopeId);
      const room = openRoomScope(handle);
      return room !== null && liveOpen.has(room);
    });
  };
  const recordRevoked = (grant: GrantedHandle) =>
    input.auditLog?.record(input.tenant, {
      at: Date.now(),
      principalId: input.actor.id,
      action: "sharing.file_read_revoked",
      resource: grant.fileId,
      scopeLabel: input.targetScope,
      status: "refused",
      detail: JSON.stringify({
        actor: input.actor.id,
        source: grant.ownerScopeId,
        grantSource: grant.source,
        target: input.targetScope,
        path: grant.handlePath,
      }),
    });
  const memoryLabels = await memoryRecallLabels(read, input.directory);
  return {
    sharingSources,
    memoryScopeId,
    notebookScopeId,
    baseRecallScopes: read,
    memoryAccess,
    memory,
    memoryLabels,
    shownRoomSources,
    remember,
    mcpTools: async (personAuthority: boolean, connectors: Promise<McpToolDescriptor[]> | undefined) => {
      const access = brainAuthority(personAuthority);
      const [listed, bound] = await Promise.all([connectors, access ? boundBrains(access.scopes) : []]);
      return withBrainTools(listed, bound);
    },
    memorySnapshot: async (sessionId?: string) => {
      roomSessionId = sessionId;
      void turnRooms();
      const notebooks = await tracePhase(
        "turn.memory_snapshot",
        () => Promise.all(read.map(async (scope) => ({ scope, facts: await turnMemory.facts?.(scope) }))),
        { attributes: (loaded) => ({ "qm.facts": loaded.reduce((sum, { facts }) => sum + (facts?.length ?? 0), 0) }) },
      );
      for (const { scope, facts } of notebooks) held.set(scope, shownFacts(facts ?? []));
      return {
        held,
        heldMessages,
        loaded: new Map(notebooks.flatMap(({ scope, facts }) => (facts?.length ? [[scope, facts] as const] : []))),
      };
    },
    recallMemory: (
      query: string,
      disclosedFacts?: Promise<ReadonlyMap<ScopeId, readonly MemoryFact[]>>,
      report?: MemoryRecallContext["report"],
      text?: string,
      sessionId?: string,
      startedAt?: number,
      dialogue?: { history: readonly Item[]; message: string },
    ) =>
      tracePhase(
        "turn.memory_recall",
        async () => {
          const context = {
            query,
            ...(text !== undefined ? { input: text } : {}),
            ...reader,
            maxChars: RECALL_MAX_CHARS,
            ...(disclosedFacts ? { disclosedFacts } : {}),
            ...(report ? { report } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(startedAt ? { startedAt } : {}),
          };
          const rooms = await turnRooms();
          const roomRows = readRoomItems({
            tenant: input.tenant,
            rooms,
            memory: input.memory,
            surfaceCache: input.surfaceCache,
            disclosure,
            context,
            history: dialogue?.history,
            query: dialogue && rooms.size ? memoryRecallQuery(dialogue.message, dialogue.history, false) : query,
            held,
            heldMessages,
            limit: RECALL_LIMIT,
          });
          return atTurnStart(() =>
            recallAcrossScopes(
              turnMemory,
              read,
              context,
              memoryLabels,
              roomRows.then((rows) => {
                for (const { scope } of rows) memoryLabels.set(scope, rooms.get(scope)!.label);
                return rows;
              }),
            ),
          );
        },
        { attributes: (recalled) => ({ "qm.recalled": recalled.length }) },
      ),
    recallCards: async (
      text: string | undefined,
      personAuthority: boolean,
      history: readonly Item[],
      startedAt: number,
    ) => {
      const access = brainAuthority(personAuthority);
      if (!access || !text || memoryPolicy.card === "off") return [];
      const brains = await boundBrains(access.scopes);
      return atTurnStart(() =>
        brainCards({
          memory,
          brains,
          message: text,
          delivered: deliveredCards(history),
          directory: input.directory,
          by: access.by,
          context: { ...(input.audienceScopeId ? { audienceScopeId: input.audienceScopeId } : {}), startedAt },
        }),
      );
    },
    searchMemory: async (
      query: string,
      limit = 20,
      scope?: ScopeId,
      report?: MemoryRecallContext["report"],
      sessionId?: string,
    ) => {
      const rooms = await freshRooms();
      if (scope !== undefined && !read.includes(scope) && !rooms.has(scope)) return null;
      const context = {
        query,
        ...reader,
        ...(report ? { report } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
      const count = notebookSearchLimit(limit);
      const [base, roomHits] = await Promise.all([
        searchNotebooks(
          forRooms(async () => rooms),
          read,
          query,
          count,
          scope,
          context,
          remember,
        ),
        readRoomItems({
          tenant: input.tenant,
          rooms,
          memory: input.memory,
          surfaceCache: input.surfaceCache,
          disclosure,
          context,
          limit: count,
          scope,
          tool: "search",
        }),
      ]);
      const hits = base?.hits ?? [];
      for (const row of roomHits.slice(0, count - hits.length)) {
        remember(row.scope, row.sources);
        const line = `[${row.scope}] ${row.text}`;
        hits.push(line);
        base?.replayHits?.push(line);
      }
      if (scope && hits.length && (rooms.has(scope) || sharingSources.includes(scope))) recordRead(scope, "memory");
      return hits.length || read.length || rooms.size ? (base ?? { hits }) : null;
    },
    readMemory: async (scope: ScopeId): Promise<string | null> => {
      const rooms = await freshRooms();
      if (!read.includes(scope)) {
        if (!rooms.has(scope)) return null;
        const rows = await readRoomItems({
          tenant: input.tenant,
          rooms,
          memory: input.memory,
          disclosure,
          context: reader,
          scope,
          tool: "read",
        });
        for (const row of rows) remember(row.scope, row.sources);
        if (rows.length) recordRead(scope, "memory");
        return rows.map((row) => row.text).join("\n");
      }
      return readNotebook(
        forRooms(async () => rooms),
        scope,
        remember,
      );
    },
    listFiles: () => handles,
    liveFiles: () => filterReadable(handles),
    personaSkillScopes,
    listSkills: async (sources?: readonly string[]) => {
      const sharingSources = input.external
        ? []
        : await sharingSourcesForTurn({ ...input, posture: resolution.sharingPosture });
      const skillScopes = [
        ...new Set([
          memoryScopeId,
          ...resolution.readOnlyScopeIds.filter((scope) => scope !== resolution.orgScopeId),
          ...sharingSources,
          ...(!input.external ? [resolution.orgScopeId] : []),
        ]),
      ].filter((scope) => loadsScopeContext(input.actor.id, scope, input.ownScopeBotWork));
      const readable = sources?.every((source) => skillScopes.some((scope) => scope === source))
        ? skillScopes
        : [...new Set([...skillScopes, ...(await personaSkillScopes())])];
      const grantedSkills: GrantedSkillRef[] = input.external
        ? []
        : (
            await input.acl
              .sharedOfKindForAudience(
                input.tenant,
                "skill",
                input.audience,
                input.targetScope,
                resolution.orgScopeId,
                entitledScopes(input.ownScopeBotWork),
              )
              .catch(swallowAs("context: skill grants for audience", []))
          ).map((grant) => ({ id: parseRef(grant.ref).id, ownerScopeId: grant.ownerScopeId }));
      return {
        skills:
          (await input.skills?.visibleFor(
            sources ? readable.filter((scope) => sources.includes(scope)) : readable,
            sources ? grantedSkills.filter((grant) => sources.includes(grant.ownerScopeId)) : grantedSkills,
          )) ?? [],
        sharingSources,
        skillSources: [...new Set([...skillScopes, ...grantedSkills.map((grant) => grant.ownerScopeId)])],
      };
    },
    readFile: (path: string) =>
      readContextFile(
        path,
        handles,
        input.files,
        (grant) => {
          if (grant.source !== "acl_grant") recordRead(grant.ownerScopeId, grant.fileId);
        },
        filterReadable,
        (revoked) => {
          for (const grant of revoked) recordRevoked(grant);
        },
      ),
  };
}

export type TurnContext = Awaited<ReturnType<typeof resolveTurnContext>>;
