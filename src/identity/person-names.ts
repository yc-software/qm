import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { isTrustedSubject, personIds, samePerson } from "../directory/person.ts";
import { parseScopeId } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import type { UserRecord, UserStore } from "./user-store.ts";

export const UNKNOWN_PERSON = "Unknown person";

const isOpaqueSignIn = (value: string): boolean => value.includes(":") || isUuid(value);

const isEmail = (value: string): boolean => /^[^\s@:]+@[^\s@]+$/.test(value.trim());

function realName(
  principalId: string,
  name: string | null | undefined,
  aliases?: readonly string[],
): string | undefined {
  const trimmed = name?.trim();
  if (
    !trimmed ||
    samePerson(trimmed, principalId) ||
    isTrustedSubject(trimmed) ||
    isUuid(trimmed) ||
    aliases?.some((alias) => samePerson(trimmed, alias))
  )
    return undefined;
  return trimmed;
}

export function personLabel(
  principalId: string,
  known: { displayName?: string | null; user?: Pick<UserRecord, "displayName" | "aliases"> | null } = {},
): string {
  const aliases = known.user?.aliases;
  return (
    realName(principalId, known.displayName, aliases) ??
    realName(principalId, known.user?.displayName, aliases) ??
    (isEmail(principalId) ? principalId.trim() : undefined) ??
    known.user?.aliases.find(isEmail) ??
    (isOpaqueSignIn(principalId) ? UNKNOWN_PERSON : principalId.trim())
  );
}

export interface PersonNames {
  storedNames(principalIds: readonly string[]): Promise<Map<string, string>>;
  labels(principalIds: readonly string[]): Promise<Map<string, string>>;
}

async function resolveUsers(
  users: Pick<UserStore, "resolve"> | undefined,
  ids: readonly string[],
): Promise<Map<string, UserRecord>> {
  return ids.length && users
    ? await users.resolve(ids).catch(swallowAs("person names: resolve users", new Map<string, UserRecord>()))
    : new Map();
}

async function resolveDirectoryNames(
  directory: Pick<DirectoryStore, "getMany"> | undefined,
  ids: readonly string[],
  found: Map<string, UserRecord>,
): Promise<Map<string, string>> {
  if (!ids.length || !directory) return new Map();
  const candidates = new Map(
    ids.map((id) => [id, [...new Set([id, ...(found.get(id)?.aliases ?? []), ...personIds(id)])]]),
  );
  const all = [...new Set([...candidates.values()].flat())];
  const members = await directory
    .getMany(all)
    .catch(swallowAs("person names: directory lookup", new Map<string, DirectoryMember>()));
  const listed = new Map<string, string>();
  for (const [id, aliases] of candidates) {
    for (const alias of aliases) {
      const name = realName(id, members.get(alias)?.displayName, aliases);
      if (name) {
        listed.set(id, name);
        break;
      }
    }
  }
  return listed;
}

export function createPersonNames(deps: {
  users?: Pick<UserStore, "resolve">;
  directory?: Pick<DirectoryStore, "getMany">;
}): PersonNames {
  return {
    async storedNames(principalIds) {
      const found = await resolveUsers(deps.users, principalIds);
      const names = new Map<string, string>();
      for (const id of principalIds) {
        const user = found.get(id);
        const name = realName(id, user?.displayName, user?.aliases);
        if (name) names.set(id, name);
      }
      return names;
    },
    async labels(principalIds) {
      const ids = [...new Set(principalIds)];
      const found = await resolveUsers(deps.users, ids);
      const listed = await resolveDirectoryNames(deps.directory, ids, found);
      return new Map(
        ids.map((id) => [id, personLabel(id, { displayName: listed.get(id), user: found.get(id) })] as const),
      );
    },
  };
}

export async function resolvePersonalScopes(
  deps: { users?: Pick<UserStore, "resolve">; directory?: Pick<DirectoryStore, "getMany"> },
  scopes: readonly string[],
): Promise<Map<string, { label?: string; name?: string }>> {
  const parsed = [...new Set(scopes)]
    .map((scope) => [scope, parseScopeId(scope)] as const)
    .filter(([, p]) => p.kind === "personal" && p.ref);
  const refs = [...new Set(parsed.map(([, p]) => p.ref))];
  if (!refs.length) return new Map();
  const found = await resolveUsers(deps.users, refs);
  const listed = await resolveDirectoryNames(deps.directory, refs, found);
  const result = new Map<string, { label?: string; name?: string }>();
  for (const [scope, { ref }] of parsed) {
    const user = found.get(ref);
    const resolved = personLabel(ref, { displayName: listed.get(ref), user });
    const name = resolved && resolved !== UNKNOWN_PERSON && (resolved !== ref || isEmail(ref)) ? resolved : undefined;
    const label = user?.principalId ? `personal:${user.principalId}` : undefined;
    if (name || label) result.set(scope, { ...(label ? { label } : {}), ...(name ? { name } : {}) });
  }
  return result;
}
