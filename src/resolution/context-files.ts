import { fileGrantKey, reachableFileGrants, type AclStore } from "../acl/acl-store.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, type GrantedHandle, type Principal, type ScopeId } from "../types.ts";
import type { ScopedConfigStore } from "./config-store.ts";
import { entitledScopes } from "./context-filter.ts";
import type { IsCurrentSharedScopeMember } from "./scope-membership.ts";
import { filterOpenScopes, openRoomScope } from "./sharing-access.ts";

const MAX_SHARED_ARTIFACT_BYTES = 10 * 1024 * 1024;

async function readGrantedArtifactBytes(
  files: FileArtifactStore | undefined,
  ownerScopeId: ScopeId,
  fileId: string,
): Promise<Buffer | null> {
  if (!files) return null;
  const opened = await files.open(fileId);
  if (!opened) return null;
  if (opened.artifact.ownerScopeId !== ownerScopeId) {
    opened.stream.destroy();
    return null;
  }
  if (opened.sizeBytes > MAX_SHARED_ARTIFACT_BYTES) {
    opened.stream.destroy();
    throw new Error(
      `shared file ${opened.artifact.name} is ${opened.sizeBytes} bytes — larger than the ${MAX_SHARED_ARTIFACT_BYTES}-byte shared-read limit`,
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of opened.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_SHARED_ARTIFACT_BYTES) {
      opened.stream.destroy();
      throw new Error(
        `shared file ${opened.artifact.name} exceeds the ${MAX_SHARED_ARTIFACT_BYTES}-byte shared-read limit`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export type SharedFileErrorCode = "shared_handle_ambiguous" | "shared_file_revoked";

export async function readContextFile(
  path: string,
  handles: readonly GrantedHandle[],
  files?: FileArtifactStore,
  onRead?: (grant: GrantedHandle) => void,
  filterReadable?: (candidates: readonly GrantedHandle[]) => Promise<GrantedHandle[]>,
  onRevoked?: (revoked: readonly GrantedHandle[]) => void,
): Promise<
  { grant: GrantedHandle; bytes: Uint8Array | null } | { error: string; errorCode: SharedFileErrorCode } | null
> {
  const matches = handles.filter((grant) => grant.handlePath === path);
  if (!matches.length) return null;
  const distinct = [
    ...new Map(matches.map((grant) => [fileGrantKey(grant.ownerScopeId, grant.fileId), grant])).values(),
  ];
  const active = filterReadable ? await filterReadable(distinct) : distinct;
  if (!active.length) {
    onRevoked?.(distinct);
    return {
      errorCode: "shared_file_revoked",
      error: `"${path}" is no longer shared with this conversation (access was removed during this turn); nothing was read. Ask the file's owner to share it again, or continue without it.`,
    };
  }
  if (active.length > 1) {
    return {
      errorCode: "shared_handle_ambiguous",
      error: `ERROR: ambiguous shared handle "${path}" maps to ${active.length} different files`,
    };
  }
  const grant = active[0]!;
  const bytes = await readGrantedArtifactBytes(files, grant.ownerScopeId, grant.fileId);
  if (bytes !== null) onRead?.(grant);
  return { grant, bytes };
}

export interface SharedFileAccessInput {
  tenant: Tenant;
  external: boolean;
  actor: Principal;
  audience: readonly Principal[];
  targetScope: ScopeId;
  orgScopeId: ScopeId;
  personAuthority: boolean;
  ownScopeBotWork: boolean;
  handles: readonly GrantedHandle[];
  acl: Pick<AclStore, "find">;
  files: FileArtifactStore;
  config?: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
  personas?: Pick<PersonaService, "forTurn">;
  personaConsultation?: () => Promise<{ tenant: Tenant; via: readonly string[]; scopes: readonly ScopeId[] }>;
  auditLog?: AuditLog;
  onCarriedRead: (ownerScopeId: ScopeId, fileId: string) => void;
}

export function createSharedFileAccess(input: SharedFileAccessInput) {
  const filterReadable = async (candidates: readonly GrantedHandle[]): Promise<GrantedHandle[]> => {
    if (input.external || candidates.length === 0) return [];
    const aclItems = candidates.filter((h) => h.source === "acl_grant");
    const openRooms = [
      ...new Set(
        candidates
          .filter((h) => h.source === "open_posture")
          .map((h) => openRoomScope(h.ownerScopeId, input.actor.id, input.targetScope))
          .filter((scope): scope is ScopeId => scope !== null),
      ),
    ];
    const personaScopes = [...new Set(candidates.filter((h) => h.source === "persona").map((h) => h.ownerScopeId))];
    const [liveFiles, liveAcl, liveOpen, livePersonas] = await Promise.all([
      input.files
        .resolveByIds(candidates.map((h) => ({ id: h.fileId, ownerScopeId: h.ownerScopeId })))
        .then((rows) => new Set(rows.map((f) => fileGrantKey(f.ownerScopeId, f.id)))),
      aclItems.length
        ? reachableFileGrants(
            input.acl,
            input.tenant,
            aclItems.map((h) => ({ ownerScopeId: h.ownerScopeId, ref: h.fileId })),
            input.audience,
            input.targetScope,
            input.orgScopeId,
            entitledScopes(input.ownScopeBotWork),
          )
        : new Set<string>(),
      openRooms.length &&
      input.personAuthority &&
      input.actor.type === "internal" &&
      input.config &&
      input.isCurrentSharedScopeMember
        ? filterOpenScopes({
            actorId: input.actor.id,
            scopes: openRooms,
            config: input.config,
            isCurrentSharedScopeMember: input.isCurrentSharedScopeMember,
          }).then((open) => new Set(open))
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
      const key = fileGrantKey(handle.ownerScopeId, handle.fileId);
      if (!liveFiles.has(key)) return false;
      if (handle.source === "acl_grant") return liveAcl.has(key);
      if (handle.source === "persona") return livePersonas.has(handle.ownerScopeId);
      const room = openRoomScope(handle.ownerScopeId, input.actor.id, input.targetScope);
      return room !== null && liveOpen.has(room);
    });
  };
  const recordRevoked = (revoked: readonly GrantedHandle[]) => {
    if (!input.auditLog || !revoked.length) return;
    const at = Date.now();
    const events = revoked.map((grant) => ({
      at,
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
    }));
    if (input.auditLog.recordMany) input.auditLog.recordMany(input.tenant, events);
    else for (const event of events) input.auditLog.record(input.tenant, event);
  };
  return {
    liveFiles: () => filterReadable(input.handles),
    readFile: (path: string) =>
      readContextFile(
        path,
        input.handles,
        input.files,
        (grant) => {
          if (grant.source !== "acl_grant") input.onCarriedRead(grant.ownerScopeId, grant.fileId);
        },
        filterReadable,
        recordRevoked,
      ),
  };
}
