import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { parseScopeId, type ScopeId } from "../types.ts";
import { swallowAs } from "../util/errors.ts";

export async function memoryRecallLabels(
  scopes: readonly ScopeId[],
  directory?: Pick<DirectoryStore, "get" | "resolveChannel" | "groupRosters">,
): Promise<Map<string, string>> {
  const labels = await Promise.all(
    scopes.map(async (scope): Promise<[string, string | undefined]> => {
      const { kind, ref } = parseScopeId(scope);
      let label: string | undefined;
      if (kind === "personal" && ref) {
        label = (await directory?.get(ref).catch(swallowAs("memory label: person", null)))?.displayName ?? ref;
      } else if (kind === "org") {
        label = "Organization";
      } else if ((kind === "channel" || kind === "group") && ref) {
        const resolved = await directory?.resolveChannel(ref).catch(swallowAs("memory label: channel", null));
        if (resolved?.kind === "one" && resolved.channel.channelId.toLowerCase() === ref.toLowerCase())
          label = kind === "channel" ? `#${resolved.channel.name}` : resolved.channel.name;
      }
      return [scope, label?.replace(/\s+/g, " ").trim() || undefined];
    }),
  );
  const unnamedGroups = labels.flatMap(([scope, label]) =>
    !label && parseScopeId(scope).kind === "group" ? [parseScopeId(scope).ref] : [],
  );
  const rosters = unnamedGroups.length
    ? await directory
        ?.groupRosters(unnamedGroups)
        .catch(swallowAs("memory label: group rosters", new Map<string, DirectoryMember[]>()))
    : undefined;
  return new Map(
    labels.map(([scope, label]) => {
      const members = rosters?.get(parseScopeId(scope).ref);
      const groupLabel = members?.length
        ? `Group DM with ${members.map((member) => member.displayName).join(", ")}`
        : undefined;
      return [scope, label ?? groupLabel ?? scope];
    }),
  );
}
