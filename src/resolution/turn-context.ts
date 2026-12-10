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
import type { AclStore } from "../acl/acl-store.ts";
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
  scopeId,
  type Resolution,
  type ScopeId,
  type Principal,
} from "../types.ts";
import { carriedFileHandles, sharingSourcesForTurn } from "./sharing-access.ts";

import { createMembershipControlsScope, type CurrentScopeMembers } from "./scope-membership.ts";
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
  acl: Pick<AclStore, "sharedOfKindForAudience">;
  memoryPolicy: MemoryPolicy;
  useMemory: boolean;
  ownScopeBotWork: boolean;
  notebookOnly?: boolean;
  personas?: Pick<PersonaService, "summaries">;
  sharedNotebook?: ScopeId;
  memory: MemoryService;
  files: FileArtifactStore;
  skills?: SkillStore;
  auditLog?: AuditLog;
  currentScopeMembers?: CurrentScopeMembers;
  confirmedExternalAudience?: () => Promise<boolean>;
  externalRoomScope?: ScopeId;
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
    ...(input.confirmedExternalAudience ? { confirmedExternalAudience: input.confirmedExternalAudience } : {}),
    ...(parseScopeId(input.targetScope).kind === "personal" ? { memberRooms: freshRooms } : {}),
  };
  const externalNow = async (): Promise<boolean> =>
    input.external === true || (await input.confirmedExternalAudience?.()) === true;
  const externalRoomScope =
    input.externalRoomScope ??
    [input.audienceScopeId, input.targetScope].find((scope): scope is ScopeId => isSharedScope(scope));
  const externalReadScopes = () => (externalRoomScope ? read.filter((scope) => scope === externalRoomScope) : []);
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
  const carried = resolution.personaScopeId ? [...sharingSources, resolution.personaScopeId] : sharingSources;
  const handles = [...resolution.grantedHandles, ...(await carriedFileHandles(carried, input.files))];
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
      const isExt = await externalNow();
      const scopes = isExt ? externalReadScopes() : read;
      if (!isExt) void turnRooms();
      const notebooks = await tracePhase(
        "turn.memory_snapshot",
        () => Promise.all(scopes.map(async (scope) => ({ scope, facts: await turnMemory.facts?.(scope) }))),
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
          const isExt = await externalNow();
          const scopes = isExt ? externalReadScopes() : read;
          const rooms = isExt ? new Map() : await turnRooms();
          const roomRows = isExt
            ? Promise.resolve([])
            : readRoomItems({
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
              scopes,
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
      if (await externalNow()) return [];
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
      const isExt = await externalNow();
      const allowedRead = isExt ? externalReadScopes() : read;
      const rooms = isExt ? new Map() : await freshRooms();
      if (scope !== undefined && !allowedRead.includes(scope) && !rooms.has(scope)) return null;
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
          allowedRead,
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
      return hits.length || allowedRead.length || rooms.size ? (base ?? { hits }) : null;
    },
    readMemory: async (scope: ScopeId): Promise<string | null> => {
      const isExt = await externalNow();
      const allowedRead = isExt ? externalReadScopes() : read;
      const rooms = isExt ? new Map() : await freshRooms();
      if (!allowedRead.includes(scope)) {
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
    personaSkillScopes,
    listSkills: async (sources?: readonly string[]) => {
      const isExt = await externalNow();
      const sharingSources = isExt ? [] : await sharingSourcesForTurn({ ...input, posture: resolution.sharingPosture });
      const externalSkillScopes = externalRoomScope ? [externalRoomScope] : [];
      const skillScopes = (
        isExt
          ? externalSkillScopes
          : [
              ...new Set([
                memoryScopeId,
                ...resolution.readOnlyScopeIds.filter((scope) => scope !== resolution.orgScopeId),
                ...sharingSources,
                resolution.orgScopeId,
              ]),
            ]
      ).filter((scope) => loadsScopeContext(input.actor.id, scope, input.ownScopeBotWork));
      const readable =
        isExt || sources?.every((source) => skillScopes.some((scope) => scope === source))
          ? skillScopes
          : [...new Set([...skillScopes, ...(await personaSkillScopes())])];
      const grantedSkills: GrantedSkillRef[] = isExt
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
    readFile: async (path: string) => {
      if (!handles.some((grant) => grant.handlePath === path)) return null;
      if (await externalNow()) return null;
      return readContextFile(path, handles, input.files, (grant) => {
        if (grant.carried) recordRead(grant.ownerScopeId, grant.fileId);
      });
    },
  };
}

export type TurnContext = Awaited<ReturnType<typeof resolveTurnContext>>;
