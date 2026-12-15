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

export async function isOpenScopeMember(input: {
  actorId: string;
  scope: ScopeId;
  config: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember: IsCurrentSharedScopeMember;
}): Promise<boolean> {
  const { kind } = parseScopeId(input.scope);
  return (
    (kind === "channel" || kind === "group") &&
    (await input.isCurrentSharedScopeMember(input.actorId, input.scope)) &&
    (await input.config.resolveSharingPostureDurable(personalScope(input.actorId), input.scope)) === "open"
  );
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
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt));
  const seen = new Set<ScopeId>();
  const sources: ScopeId[] = [];
  for (const session of candidates.slice(0, MAX_OPEN_CANDIDATES)) {
    if (seen.has(session.scopeId)) continue;
    seen.add(session.scopeId);
    if (!(await input.isCurrentSharedScopeMember(input.actor.id, session.scopeId))) continue;
    if ((await input.config.resolveSharingPostureDurable(personal, session.scopeId)) !== "open") continue;
    sources.push(session.scopeId);
    if (sources.length >= MAX_OPEN_SHARED_SCOPES) break;
  }
  return sources;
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
