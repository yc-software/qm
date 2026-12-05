import { memoryRecallLabels } from "../memory/recall-labels.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import { disclosedMemory, type MemoryDisclosure } from "../memory/disclosure.ts";
import { readNotebook, recallAcrossScopes, recallLabel, searchNotebooks } from "../memory/cross-scope.ts";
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
import { isSharedScope, scopeId, type Resolution, type ScopeId, type Principal } from "../types.ts";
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
  directory?: DirectoryStore;
  projects?: Pick<ProjectStore, "recognizes" | "name">;
};

const BRAIN_ABOUT =
  "The person's brains here are read as them: check them before saying you don't know someone or something.";

export function withBrainTools(
  connectors: McpToolDescriptor[] | undefined,
  brains: readonly Pick<BoundBrain, "id" | "label" | "tools">[],
): McpToolDescriptor[] | undefined {
  const listed = brains.filter((brain) => brain.tools.length > 0);
  if (!listed.length) return connectors;
  return uniqueTools([
    ...(connectors ?? []),
    ...listed.flatMap((brain, index) =>
      brain.tools.map((tool) => ({
        ...connectorTool(
          { id: `brain.${brain.id}`, name: recallLabel(brain.label), readOnly: true },
          index === 0 ? { about: BRAIN_ABOUT } : {},
          tool,
        ),
        brain: brain.id,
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
  const baseRecallScopes = useMemory
    ? recallMemoryScopes(memoryPolicy, notebookScopeId, resolution.readOnlyScopeIds)
    : [];
  const read = [
    ...new Set([
      ...baseRecallScopes,
      ...(useMemory && memoryPolicy.recall === "visible" ? sharingSources.filter(isSharedScope) : []),
    ]),
  ];
  const memoryAccess =
    (useMemory && memoryPolicy.capture !== "off") || read.length
      ? {
          ...(useMemory && memoryPolicy.capture !== "off" ? { write: notebookScopeId } : {}),
          read,
          ...(input.notebookOnly ? { notebookOnly: true as const } : {}),
        }
      : undefined;
  const recordRead = (scope: ScopeId, resource: string) => {
    if (!sharingSources.includes(scope)) return;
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
    nativeScopes: baseRecallScopes,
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
  };
  const memory = disclosedMemory(input.memory, disclosure);
  const reader = {
    actorId: input.actor.id,
    ...(input.audienceScopeId ? { audienceScopeId: input.audienceScopeId } : {}),
  };
  const brainAuthority = (personAuthority: boolean) => {
    const by = turnAuthority(input.actor.id, memoryAccess, personAuthority);
    return read.includes(memoryScopeId) && brainActsAsPerson(by, memoryScopeId, input.audienceScopeId) ? by : undefined;
  };
  const listBrains = async () =>
    (await memory.brains?.(memoryScopeId, reader).catch(swallowAs("turn context: brains", []))) ?? [];
  let listedBrains: Promise<BoundBrain[]> | undefined;
  const boundBrains = () => (listedBrains ??= listBrains());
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
  const memoryLabels = await memoryRecallLabels(read, input.directory, input.projects);
  return {
    sharingSources,
    memoryScopeId,
    notebookScopeId,
    baseRecallScopes,
    memoryAccess,
    memory,
    memoryLabels,
    mcpTools: async (personAuthority: boolean, connectors: Promise<McpToolDescriptor[]> | undefined) => {
      const [listed, bound] = await Promise.all([connectors, brainAuthority(personAuthority) ? boundBrains() : []]);
      return withBrainTools(listed, bound);
    },
    memorySnapshot: async () => {
      const notebooks = await tracePhase(
        "turn.memory_snapshot",
        () => Promise.all(read.map(async (scope) => ({ scope, facts: await memory.facts?.(scope) }))),
        { attributes: (loaded) => ({ "qm.facts": loaded.reduce((sum, { facts }) => sum + (facts?.length ?? 0), 0) }) },
      );
      for (const { scope } of notebooks) recordRead(scope, "memory");
      return {
        held: new Map(notebooks.map(({ scope, facts }) => [scope, shownFacts(facts ?? [])])),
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
    ) =>
      tracePhase(
        "turn.memory_recall",
        () =>
          recallAcrossScopes(
            memory,
            read,
            {
              query,
              ...(text !== undefined ? { input: text } : {}),
              ...reader,
              maxChars: RECALL_MAX_CHARS,
              ...(disclosedFacts ? { disclosedFacts } : {}),
              ...(report ? { report } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(startedAt ? { startedAt } : {}),
            },
            memoryLabels,
          ),
        { attributes: (recalled) => ({ "qm.recalled": recalled.length }) },
      ),
    recallCards: async (
      text: string | undefined,
      personAuthority: boolean,
      history: readonly Item[],
      startedAt: number,
    ) => {
      const by = brainAuthority(personAuthority);
      if (!by || !text || memoryPolicy.card === "off") return [];
      return brainCards({
        memory,
        brains: await boundBrains(),
        scopeId: memoryScopeId,
        message: text,
        delivered: deliveredCards(history),
        directory: input.directory,
        by,
        context: { ...(input.audienceScopeId ? { audienceScopeId: input.audienceScopeId } : {}), startedAt },
      });
    },
    searchMemory: async (
      query: string,
      limit = 20,
      scope?: ScopeId,
      report?: MemoryRecallContext["report"],
      sessionId?: string,
    ) => {
      const hits = await searchNotebooks(memory, read, query, limit, scope, {
        ...reader,
        ...(report ? { report } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (hits) for (const source of scope === undefined ? read : [scope]) recordRead(source, "memory");
      return hits;
    },
    readMemory: async (scope: ScopeId): Promise<string | null> => {
      if (!read.includes(scope)) return null;
      const body = await readNotebook(memory, scope);
      recordRead(scope, "memory");
      return body;
    },
    listFiles: () => handles,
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
      readContextFile(path, handles, input.files, (grant) => {
        if (grant.carried) recordRead(grant.ownerScopeId, grant.fileId);
      }),
  };
}

export type TurnContext = Awaited<ReturnType<typeof resolveTurnContext>>;
