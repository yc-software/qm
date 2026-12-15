import { samePerson } from "../directory/person.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { GrantedHandle, GrantedHandleSource, Principal, ScopeId } from "../types.ts";
import { parseScopeId, personalScope, scopeLabel } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import type { ScopedConfigStore } from "./config-store.ts";
import type { IsCurrentSharedScopeMember } from "./scope-membership.ts";
import type { SharingPosture } from "./sharing-posture.ts";

export const MAX_OPEN_SHARED_SCOPES = 25;
const MAX_OPEN_FILES = 200;
const MAX_OPEN_CANDIDATES = 100;

interface SharingSourcesInput {
  posture: SharingPosture | undefined;
  actor: Principal;
  personAuthority: boolean;
  targetScope: ScopeId;
  config?: ScopedConfigStore;
  sessions: Pick<SessionStore, "listByParticipant">;
  isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
}

export function openRoomScope(ownerScopeId: ScopeId, actorId: string, targetScope: ScopeId): ScopeId | null {
  const owner = parseScopeId(ownerScopeId);
  const targetKind = parseScopeId(targetScope).kind;
  if ((owner.kind === "channel" || owner.kind === "group") && targetKind === "personal") return ownerScopeId;
  if (
    owner.kind === "personal" &&
    samePerson(owner.ref, actorId) &&
    (targetKind === "channel" || targetKind === "group")
  )
    return targetScope;
  return null;
}

export async function isOpenScopeMember(input: {
  actorId: string;
  scope: ScopeId;
  config: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember: IsCurrentSharedScopeMember;
}): Promise<boolean> {
  const { kind } = parseScopeId(input.scope);
  if (kind !== "channel" && kind !== "group") return false;
  const [member, posture] = await Promise.all([
    input.isCurrentSharedScopeMember(input.actorId, input.scope),
    input.config.resolveSharingPostureDurable(personalScope(input.actorId), input.scope),
  ]);
  return member && posture === "open";
}

export async function filterOpenScopes(input: {
  actorId: string;
  scopes: readonly ScopeId[];
  config: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember: IsCurrentSharedScopeMember;
}): Promise<ScopeId[]> {
  const unique = [...new Set(input.scopes)].filter((scope) => {
    const { kind } = parseScopeId(scope);
    return kind === "channel" || kind === "group";
  });
  if (!unique.length) return [];
  const personal = personalScope(input.actorId);
  const [members, postures] = await Promise.all([
    input.isCurrentSharedScopeMember.many
      ? input.isCurrentSharedScopeMember.many(input.actorId, unique).then((held) => new Set(held))
      : Promise.all(
          unique.map(async (scope) => ((await input.isCurrentSharedScopeMember(input.actorId, scope)) ? scope : null)),
        ).then((held) => new Set(held.filter((s): s is ScopeId => s !== null))),
    Promise.all(unique.map((scope) => input.config.resolveSharingPostureDurable(personal, scope))),
  ]);
  return unique.filter((scope, i) => members.has(scope) && postures[i] === "open");
}

export async function sharingSourcesForTurn(input: SharingSourcesInput): Promise<ScopeId[]> {
  if (
    input.posture !== "open" ||
    input.actor.type !== "internal" ||
    !input.personAuthority ||
    !input.config ||
    !input.isCurrentSharedScopeMember
  )
    return [];
  const targetKind = parseScopeId(input.targetScope).kind;
  const personal = personalScope(input.actor.id);
  if (targetKind === "channel" || targetKind === "group") {
    return (await input.isCurrentSharedScopeMember(input.actor.id, input.targetScope)) ? [personal] : [];
  }
  if (targetKind !== "personal") return [];
  const sessions = await input.sessions
    .listByParticipant(input.actor.id, { limit: MAX_OPEN_CANDIDATES })
    .catch(swallowAs("sharing sources: participant sessions", []));
  const candidates = [...sessions]
    .filter((session) => {
      const kind = parseScopeId(session.scopeId).kind;
      return kind === "channel" || kind === "group";
    })
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt))
    .slice(0, MAX_OPEN_CANDIDATES)
    .map((session) => session.scopeId);
  return (
    await filterOpenScopes({
      actorId: input.actor.id,
      scopes: candidates,
      config: input.config,
      isCurrentSharedScopeMember: input.isCurrentSharedScopeMember,
    })
  ).slice(0, MAX_OPEN_SHARED_SCOPES);
}

function handleSource(scope: ScopeId): string {
  return scopeLabel(scope).replace(/[^A-Za-z0-9._-]+/g, "-");
}

function handlePath(path: string): string {
  return path
    .split(/[\\/]+/)
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => part.replace(/[^A-Za-z0-9._-]+/g, "-"))
    .join("/");
}

export async function carriedFileHandles(
  sourceScopes: readonly ScopeId[],
  files: Pick<FileArtifactStore, "listOwnedByScopes">,
  source: Exclude<GrantedHandleSource, "acl_grant"> = "open_posture",
): Promise<GrantedHandle[]> {
  const handles = new Map<string, GrantedHandle>();
  for (const sourceScope of sourceScopes) {
    const remaining = MAX_OPEN_FILES - handles.size;
    if (remaining <= 0) break;
    const page = await files.listOwnedByScopes([sourceScope], { limit: remaining });
    for (const file of page.files) {
      if (handles.size >= MAX_OPEN_FILES) break;
      handles.set(file.id, {
        source,
        handlePath: `shared/open-${handleSource(sourceScope)}/${file.id}/${handlePath(file.name)}`,
        ownerScopeId: sourceScope,
        fileId: file.id,
        permission: "read",
      });
    }
  }
  return [...handles.values()];
}
