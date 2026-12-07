import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { isTrustedSubject, personIds, samePerson } from "../directory/person.ts";
import { parseScopeId } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import type { UserRecord, UserStore } from "./user-store.ts";

export const UNKNOWN_PERSON = "Unknown person";

const isOpaqueSignIn = (value: string): boolean => value.includes(":") || isUuid(value);

const isOpaqueDisplayName = (value: string): boolean =>
  isUuid(value) || (value.includes(":") && !value.includes(" ") && !value.includes("\t") && !value.includes("\n"));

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
    isOpaqueDisplayName(trimmed) ||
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

export function createPersonNames(deps: {
  users?: Pick<UserStore, "resolve">;
  directory?: Pick<DirectoryStore, "getMany">;
}): PersonNames {
  const resolve = async (ids: readonly string[]): Promise<Map<string, UserRecord>> =>
    ids.length && deps.users
      ? await deps.users.resolve(ids).catch(swallowAs("person names: resolve users", new Map<string, UserRecord>()))
      : new Map();
  const directoryNames = async (
    ids: readonly string[],
    found: Map<string, UserRecord>,
  ): Promise<Map<string, string>> => {
    if (!ids.length || !deps.directory) return new Map();
    const candidates = new Map(
      ids.map((id) => [id, [...new Set([id, ...(found.get(id)?.aliases ?? []), ...personIds(id)])]]),
    );
    const all = [...new Set([...candidates.values()].flat())];
    const members = await deps.directory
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
  };
  return {
    async storedNames(principalIds) {
      const found = await resolve(principalIds);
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
      const found = await resolve(ids);
      const listed = await directoryNames(ids, found);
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
  const found = deps.users
    ? await deps.users.resolve(refs).catch(swallowAs("person names: resolve users", new Map<string, UserRecord>()))
    : new Map<string, UserRecord>();
  const labels = await createPersonNames({
    users: { resolve: async () => found },
    directory: deps.directory,
  }).labels(refs);
  const result = new Map<string, { label?: string; name?: string }>();
  for (const [scope, { ref }] of parsed) {
    const user = found.get(ref);
    const resolved = labels.get(ref);
    const name = resolved && resolved !== UNKNOWN_PERSON && (resolved !== ref || isEmail(ref)) ? resolved : undefined;
    const label = user?.principalId ? `personal:${user.principalId}` : undefined;
    if (name || label) result.set(scope, { ...(label ? { label } : {}), ...(name ? { name } : {}) });
  }
  return result;
}

export async function resolvePersonalScopeNames(
  deps: { users?: Pick<UserStore, "resolve">; directory?: Pick<DirectoryStore, "getMany"> },
  scopes: readonly string[],
): Promise<Map<string, string>> {
  const resolved = await resolvePersonalScopes(deps, scopes);
  const names = new Map<string, string>();
  for (const [scope, info] of resolved) if (info.name) names.set(scope, info.name);
  return names;
}
