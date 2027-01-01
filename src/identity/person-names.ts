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

type NameSources = { users?: Pick<UserStore, "resolve">; directory?: Pick<DirectoryStore, "getMany"> };

async function resolveUsers(
  users: Pick<UserStore, "resolve"> | undefined,
  ids: readonly string[],
): Promise<Map<string, UserRecord>> {
  return ids.length && users
    ? await users.resolve(ids).catch(swallowAs("person names: resolve users", new Map<string, UserRecord>()))
    : new Map();
}

async function resolveLabels(deps: NameSources, ids: readonly string[]) {
  const found = await resolveUsers(deps.users, ids);
  const candidates = new Map(
    ids.map((id) => [id, [...new Set([id, ...(found.get(id)?.aliases ?? []), ...personIds(id)])]]),
  );
  const members =
    ids.length && deps.directory
      ? await deps.directory
          .getMany([...new Set([...candidates.values()].flat())])
          .catch(swallowAs("person names: directory lookup", new Map<string, DirectoryMember>()))
      : new Map<string, DirectoryMember>();
  const listed = new Map<string, string>();
  for (const [id, aliases] of candidates) {
    const name = aliases.map((alias) => realName(id, members.get(alias)?.displayName, aliases)).find(Boolean);
    if (name) listed.set(id, name);
  }
  return { found, label: (id: string) => personLabel(id, { displayName: listed.get(id), user: found.get(id) }) };
}

export function createPersonNames(deps: NameSources): PersonNames {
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
      const { label } = await resolveLabels(deps, ids);
      return new Map(ids.map((id) => [id, label(id)] as const));
    },
  };
}

export async function resolvePersonalScopes(
  deps: NameSources,
  scopes: readonly string[],
): Promise<Map<string, { label?: string; name?: string }>> {
  const parsed = [...new Set(scopes)]
    .map((scope) => [scope, parseScopeId(scope)] as const)
    .filter(([, p]) => p.kind === "personal" && p.ref);
  const refs = [...new Set(parsed.map(([, p]) => p.ref))];
  if (!refs.length) return new Map();
  const { found, label: labelOf } = await resolveLabels(deps, refs);
  const result = new Map<string, { label?: string; name?: string }>();
  for (const [scope, { ref }] of parsed) {
    const user = found.get(ref);
    const resolved = labelOf(ref);
    const name = resolved && resolved !== UNKNOWN_PERSON && (resolved !== ref || isEmail(ref)) ? resolved : undefined;
    const label = user?.principalId ? `personal:${user.principalId}` : undefined;
    if (name || label) result.set(scope, { ...(label ? { label } : {}), ...(name ? { name } : {}) });
  }
  return result;
}
