import { pickMatch, type DirectoryMember, type DirectoryStore } from "./directory-store.ts";
import { personKey, rosterIds } from "./person.ts";
import { knownUserId } from "./person-refs.ts";
import type { Tenant } from "../tenants/context.ts";
import { externalMemberActive } from "../identity/external-members.ts";
import { personLabel } from "../identity/person-names.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import type { UserStore } from "../identity/user-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { swallowAs } from "../util/errors.ts";

export interface SignInMemberSources {
  identity: Pick<IdentityService, "listExternalMembers" | "classify">;
  sessions?: Pick<SessionStore, "distinctParticipants">;
  users?: Pick<UserStore, "resolve">;
  emailAuthMembers?: DirectoryMember[];
}

type MemberSelection = { tenant: Tenant; ids: readonly string[] };

export async function mergedDirectoryMembers(
  src: SignInMemberSources & { directory: Pick<DirectoryStore, "list" | "getMany"> },
  only?: MemberSelection,
): Promise<DirectoryMember[]> {
  const ids = only && [...new Set(only.ids.flatMap((id) => [...rosterIds(id), knownUserId(id) ?? id]))];
  const [stored, roster] = await Promise.all([
    ids ? src.directory.getMany(ids).then((matches) => [...matches.values()]) : src.directory.list(),
    only ? undefined : signInMembers(src),
  ]);
  const seen = new Set(stored.map((member) => personKey(member.principalId)));
  const missing = ids?.filter((id) => !seen.has(personKey(id)));
  const extra =
    only && missing?.length ? await signInMembers(src, { tenant: only.tenant, ids: missing }) : (roster ?? []);
  return [...stored, ...extra.filter((member) => !seen.has(personKey(member.principalId)))];
}

export async function signInMembers(src: SignInMemberSources, only?: MemberSelection): Promise<DirectoryMember[]> {
  const [externals, participants] = await Promise.all([
    src.identity.listExternalMembers(),
    src.sessions?.distinctParticipants(only) ?? [],
  ]);
  const users = await src.users
    ?.resolve(participants)
    .catch(swallowAs("directory: resolve sign-in member names", undefined));
  const candidates: DirectoryMember[] = [
    ...(src.emailAuthMembers ?? []),
    ...externals
      .filter((member) => externalMemberActive(member))
      .map((member) => ({ principalId: member.email, displayName: member.email, type: "internal" as const })),
    ...participants
      .filter((principalId) => src.identity.classify(principalId).type === "internal")
      .map((principalId) => ({
        principalId,
        displayName: personLabel(principalId, { user: users?.get(principalId) }),
        type: "internal" as const,
      })),
  ];
  const byKey = new Map<string, DirectoryMember>();
  for (const member of candidates) {
    const key = personKey(member.principalId);
    if (key && !byKey.has(key)) byKey.set(key, member);
  }
  return [...byKey.values()];
}

export function withSignInMembers(directory: DirectoryStore, src: SignInMemberSources): DirectoryStore {
  const isActive = (principalId: string) => src.identity.classify(principalId).type === "internal";
  return {
    ...directory,
    ...(directory.memberRecallRooms
      ? {
          memberRecallRooms: (tenant, actorId, sessionId, isActiveMember, readableBots) =>
            directory.memberRecallRooms!(tenant, actorId, sessionId, isActiveMember ?? isActive, readableBots),
        }
      : {}),
    async resolve(query) {
      const stored = await directory.resolve(query);
      if (stored.kind !== "none") return stored;
      const match = pickMatch(
        await signInMembers(src),
        query,
        (member) => member.principalId,
        (member) => member.displayName,
      );
      if (match.kind === "one") return { kind: "one", member: match.item };
      if (match.kind === "ambiguous") return { kind: "ambiguous", candidates: match.items };
      return { kind: "none" };
    },
  };
}
